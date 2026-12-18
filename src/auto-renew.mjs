// OfficeAce 订阅自动续费（华为云费用中心官方 BSS API）
//
// ═══════════════════════════════════════════════════════════════════
// 为什么用官方 BSS，而不是自己算到期日去下单
// ═══════════════════════════════════════════════════════════════════
//
// OfficeAce 个人体验版是免费档，不能续费；付费套餐的「自动续费」是华为云
// 费用中心统一能力：购买时选连续包月/连续包年，或对使用中的包年包月资源
// 调用 AutoRenewalResources 打开自动续费开关。开关打开后由华为云在到期前
// 按规则扣款，插件不直接下单、不碰支付密码，也不会立即扣费。
//
// 真机只读实测（2026-12-18）：OfficeAce 登录后的 STS 三元组能调通
//   POST https://bss.myhuaweicloud.com/v2/orders/suscriptions/resources/query
// 并返回当前账号的 AgentArts/OfficeAce 主资源（status=2 使用中，
// expire_policy 0=到期进入宽限期 / 3=到期自动续费）。写接口
// AutoRenewalResources 的请求体按官方文档实现，**默认关闭**，只有显式开启
// 且当前资源处于「使用中」时才设置自动续费开关；不会取消已有自动续费。
//
// ⚠ 只设置自动续费开关，不主动发起单次续费订单，也不绕过实名/余额限制；
//   余额/优惠券/信用卡不足时由华为云按官方规则重试或失败，日志如实保留。

import { signHuaweiRequest } from "./crypto.mjs"
import { redactSummary } from "./redact.mjs"

export const BSS_BASE = "https://bss.myhuaweicloud.com"
/** 官方文档路径原文拼写就是 suscriptions（少一个 b），不要改。 */
export const BSS_RESOURCE_QUERY_PATH = "/v2/orders/suscriptions/resources/query"
export const BSS_AUTO_RENEW_PATH_PREFIX = "/v2/orders/subscriptions/resources/autorenew/"
export const AGENTARTS_SERVICE_TYPE = "hws.service.type.agentarts"
/** Magpie 供应商插件选项（auth.options）的键；必须小写。 */
export const AUTO_RENEW_OPTION_KEY = "auto_renew"

const DEFAULT_CACHE_TTL_MS = 6 * 3600_000
const DEFAULT_FAILURE_TTL_MS = 15 * 60_000
const REQUEST_TIMEOUT_MS = 15_000

/** 默认关闭；options.autoRenew===true、界面开关或 MAGPIE_OFFICEACE_AUTO_RENEW=1 才开启。 */
export function autoRenewEnabled(options = {}, env = process.env, switchOn = false) {
  if (String(env?.MAGPIE_OFFICEACE_NO_AUTO_RENEW || "") === "1") return false
  return switchOn === true || options?.autoRenew === true || String(env?.MAGPIE_OFFICEACE_AUTO_RENEW || "") === "1"
}

function identityKeyOf(cred) {
  return String(cred?.accountId || cred?.user_phone || cred?.modelAppKey || "default")
}

function safeResourceOf(resource) {
  if (!resource || typeof resource !== "object") return null
  return {
    resourceId: String(resource.resource_id ?? ""),
    resourceSpecCode: String(resource.resource_spec_code ?? ""),
    serviceTypeCode: String(resource.service_type_code ?? ""),
    status: Number(resource.status),
    expirePolicy: Number(resource.expire_policy),
    expireTime: typeof resource.expire_time === "string" ? resource.expire_time : null,
  }
}

/** 把 BSS 主资源列表里属于 OfficeAce 的主资源配置挑出来（只认 agentarts + officeace.*）。 */
export function pickOfficeAceBillingResource(rows) {
  const list = Array.isArray(rows) ? rows : []
  const candidates = list.filter((row) => {
    if (!row || typeof row !== "object") return false
    const service = String(row.service_type_code ?? "")
    const spec = String(row.resource_spec_code ?? "").toLowerCase()
    const main = row.is_main_resource === 1 || row.is_main_resource === "1" || row.is_main_resource === true
    return service === AGENTARTS_SERVICE_TYPE && spec.includes("officeace") && (main || row.is_main_resource === undefined)
  })
  candidates.sort((a, b) => {
    const aActive = Number(a?.status) === 2 ? 0 : 1
    const bActive = Number(b?.status) === 2 ? 0 : 1
    if (aActive !== bActive) return aActive - bActive
    const aAt = Date.parse(a?.expire_time ?? "") || 0
    const bAt = Date.parse(b?.expire_time ?? "") || 0
    return bAt - aAt
  })
  return candidates[0] ?? null
}

/** 官方 expire_policy=3 表示到期自动续费。 */
export function isAutoRenewOn(resource) {
  return Number(resource?.expire_policy) === 3
}

/**
 * 查询华为云包年包月主资源列表（只读）。
 * @returns {Promise<{ok:true,status:number,resources:object[],totalCount:number}|{ok:false,status:number,errorCode:string,errorMsg:string}>}
 */
export async function listOfficeAceBillingResources(cred, opts = {}) {
  if (!cred?.access || !cred?.secret || !cred?.securityToken) {
    return { ok: false, status: 0, errorCode: "NoCredential", errorMsg: "凭据缺少 access / secret / securityToken" }
  }
  const fetcher = opts.fetcher ?? fetch
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : REQUEST_TIMEOUT_MS
  const body = JSON.stringify({
    only_main_resource: 1,
    limit: Number.isFinite(opts.limit) && opts.limit > 0 ? Math.min(500, Math.floor(opts.limit)) : 100,
    service_type_code: AGENTARTS_SERVICE_TYPE,
  })
  const url = `${BSS_BASE}${BSS_RESOURCE_QUERY_PATH}`
  const signed = signHuaweiRequest("POST", url, { "content-type": "application/json" }, body, cred.access, cred.secret)
  let response
  try {
    response = await fetcher(url, {
      method: "POST",
      headers: { ...signed, "X-Security-Token": cred.securityToken },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    return { ok: false, status: 0, errorCode: "NetworkError", errorMsg: redactSummary(e?.message ?? e, 160) }
  }
  const text = await response.text().catch(() => "")
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    // 非 JSON 响应按状态码判断
  }
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      errorCode: String(payload?.error_code ?? `HTTP_${response.status}`),
      errorMsg: redactSummary(payload?.error_msg ?? text ?? "", 200),
    }
  }
  if (payload && typeof payload === "object" && payload.error_code && payload.error_code !== "CBC.0000") {
    return {
      ok: false,
      status: response.status,
      errorCode: String(payload.error_code),
      errorMsg: redactSummary(payload.error_msg ?? "", 200),
    }
  }
  const resources = Array.isArray(payload?.data) ? payload.data : []
  const total = Number(payload?.total_count)
  return { ok: true, status: response.status, resources, totalCount: Number.isFinite(total) ? total : resources.length }
}

/**
 * 给一个主资源打开「自动续费」开关（写操作；只由 ensureOfficeAceAutoRenew 在显式开启后调用）。
 * 官方接口：POST /v2/orders/subscriptions/resources/autorenew/{resource_id}
 * 不传 period_type 时，华为云按资源最后一个订单的周期类型自动选择。
 */
export async function enableOfficeAceAutoRenew(cred, resourceId, opts = {}) {
  const id = String(resourceId ?? "").trim()
  if (!id) return { ok: false, status: 0, errorCode: "InvalidResourceId", errorMsg: "缺少资源 ID" }
  if (!cred?.access || !cred?.secret || !cred?.securityToken) {
    return { ok: false, status: 0, errorCode: "NoCredential", errorMsg: "凭据缺少 access / secret / securityToken" }
  }
  const timesRaw = opts.autoRenewTimes === undefined || opts.autoRenewTimes === null ? 0 : Number(opts.autoRenewTimes)
  if (!Number.isInteger(timesRaw) || timesRaw < 0 || timesRaw > 99) {
    return { ok: false, status: 0, errorCode: "InvalidAutoRenewTimes", errorMsg: "autoRenewTimes 需为 0-99 的整数" }
  }
  const period = opts.periodType === undefined || opts.periodType === null ? "" : String(opts.periodType).toUpperCase()
  if (period && period !== "MONTH" && period !== "YEAR") {
    return { ok: false, status: 0, errorCode: "InvalidPeriodType", errorMsg: "periodType 只能是 MONTH 或 YEAR" }
  }
  const bodyObj = { auto_renew_times: timesRaw }
  if (period) bodyObj.period_type = period
  const body = JSON.stringify(bodyObj)
  const url = `${BSS_BASE}${BSS_AUTO_RENEW_PATH_PREFIX}${encodeURIComponent(id)}`
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : REQUEST_TIMEOUT_MS
  const fetcher = opts.fetcher ?? fetch
  const signed = signHuaweiRequest("POST", url, { "content-type": "application/json" }, body, cred.access, cred.secret)
  let response
  try {
    response = await fetcher(url, {
      method: "POST",
      headers: { ...signed, "X-Security-Token": cred.securityToken },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    return { ok: false, status: 0, errorCode: "NetworkError", errorMsg: redactSummary(e?.message ?? e, 160) }
  }
  const text = await response.text().catch(() => "")
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    // 204 通常是空响应
  }
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      errorCode: String(payload?.error_code ?? `HTTP_${response.status}`),
      errorMsg: redactSummary(payload?.error_msg ?? text ?? "", 200),
    }
  }
  if (payload && typeof payload === "object" && payload.error_code && payload.error_code !== "CBC.0000") {
    return {
      ok: false,
      status: response.status,
      errorCode: String(payload.error_code),
      errorMsg: redactSummary(payload.error_msg ?? "", 200),
    }
  }
  return { ok: true, status: response.status, errorCode: "", errorMsg: "" }
}

const autoRenewChecks = new Map() // identity → { at, ttlMs, result }

/**
 * 确保当前账号的 OfficeAce 活跃主资源开启自动续费（默认关闭；开关打开时才调用 BSS 写接口）。
 * 只打开开关，不立即续费；已开启直接返回；资源过期/冻结不动；失败不抛。
 */
export async function ensureOfficeAceAutoRenew(cred, opts = {}) {
  const env = opts.env ?? process.env
  if (opts.enabled === false || String(env?.MAGPIE_OFFICEACE_NO_AUTO_RENEW || "") === "1") return { status: "disabled" }
  const fetcher = opts.fetcher ?? fetch
  const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now()
  const ttlMs = Number.isFinite(opts.cacheTtlMs) && opts.cacheTtlMs >= 0 ? opts.cacheTtlMs : DEFAULT_CACHE_TTL_MS
  const failureTtlMs = Number.isFinite(opts.failureTtlMs) && opts.failureTtlMs >= 0 ? opts.failureTtlMs : DEFAULT_FAILURE_TTL_MS
  const key = identityKeyOf(cred)
  if (opts.cache !== false) {
    const hit = autoRenewChecks.get(key)
    if (hit && nowMs - hit.at < hit.ttlMs) return { ...hit.result, cached: true }
  }
  const remember = (result, entryTtlMs) => {
    autoRenewChecks.set(key, { at: nowMs, ttlMs: entryTtlMs, result })
    return result
  }
  try {
    const listed = await listOfficeAceBillingResources(cred, { fetcher, timeoutMs: opts.timeoutMs, limit: opts.limit })
    if (!listed.ok) {
      return remember(
        {
          status: "failed",
          stage: "list",
          statusCode: listed.status,
          errorCode: listed.errorCode,
          errorMsg: listed.errorMsg,
        },
        failureTtlMs,
      )
    }
    const resource = pickOfficeAceBillingResource(listed.resources)
    if (!resource) return remember({ status: "no-resource" }, ttlMs)
    const summary = safeResourceOf(resource)
    if (isAutoRenewOn(resource)) return remember({ status: "already-on", resource: summary }, ttlMs)
    if (Number(resource.status) !== 2) return remember({ status: "not-active", resource: summary }, ttlMs)

    const write = await enableOfficeAceAutoRenew(cred, resource.resource_id, {
      fetcher,
      timeoutMs: opts.timeoutMs,
      autoRenewTimes: opts.autoRenewTimes,
      periodType: opts.periodType,
    })
    if (!write.ok) {
      return remember(
        {
          status: "failed",
          stage: "enable",
          statusCode: write.status,
          errorCode: write.errorCode,
          errorMsg: write.errorMsg,
          resource: summary,
        },
        failureTtlMs,
      )
    }

    let verified = false
    const again = await listOfficeAceBillingResources(cred, { fetcher, timeoutMs: opts.timeoutMs, limit: opts.limit })
    if (again.ok) {
      const current = pickOfficeAceBillingResource(again.resources)
      verified = Boolean(current && String(current.resource_id) === String(resource.resource_id) && isAutoRenewOn(current))
    }
    return remember({ status: verified ? "enabled" : "enabled-unconfirmed", verified, resource: summary }, ttlMs)
  } catch (e) {
    return { status: "failed", stage: "exception", errorMsg: redactSummary(e?.message ?? e, 160) }
  }
}
