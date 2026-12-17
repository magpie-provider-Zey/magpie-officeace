// 凭据脱敏：错误文案、上游正文摘要与日志在落盘/回显前统一走这里。
//
// 覆盖：
//   - Authorization / X-Security-Token / X-Auth-Token / Cookie 等敏感头字段
//   - Bearer / Basic / SDK-HMAC-SHA256 Access=… / Signature=…
//   - 华为云 OAuth / STS / MaaS 字段名（access_key_id、secret_access_key、
//     security_token、refresh_token、model_app_key、dpop_private_key_jwk、
//     code_verifier 等），含 camelCase 与 snake_case
//   - JWT、sk-/ak-/key-/cpa_/cpk_/tok_ 形态的 key 串
//   - 中国大陆手机号只留前三位与后四位；mobile:手机号:令牌 整段打码
//
// 只依赖标准正则，不联网、不读文件、不改动入参对象。

const REDACT_RULES = [
  // 敏感头整值：`Authorization: Bearer xxx` / `"authorization":"Basic xxx"`
  [
    /((?:"?(?:authorization|proxy-authorization|x-security-token|x-auth-token|cookie)"?\s*[:=]\s*"?))(?:(?:Bearer|Basic|SDK-HMAC-SHA256|V11-HMAC-SHA256)\s+)?[^"\s,;}]+/gi,
    "$1[REDACTED]",
  ],
  // 签名串里的 AK / Signature
  [/\b(Access=)[A-Za-z0-9_.-]{4,}/g, "$1[REDACTED]"],
  [/\b(Signature=)[0-9a-f]{16,}/gi, "$1[REDACTED]"],
  // Bearer / Basic
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]"],
  [/\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[REDACTED]"],
  // DPoP 私钥 JWK 整对象打码（里面有 d/x/y 私钥分量）
  [
    /("?(?:dpop[_-]?private[_-]?key[_-]?jwk|dpopPrivateJwk)"?\s*[:=]\s*)"?\{[^}]*\}?"?/gi,
    "$1[REDACTED]",
  ],
  // 华为云与常见凭据字段名
  [
    /("?(?:access[_-]?key[_-]?id|secret[_-]?access[_-]?key|security[_-]?token|securityToken|refresh[_-]?token|refreshToken|access[_-]?token|accessToken|model[_-]?app[_-]?key|model[_-]?app[_-]?secret|modelAppKey|modelAppSecret|dpop[_-]?private[_-]?key[_-]?jwk|dpopPrivateJwk|code[_-]?verifier|codeVerifier|api[_-]?key|apiKey|password|secret|token)"?\s*[:=]\s*"?)[^"\s,;}]+/gi,
    "$1[REDACTED]",
  ],
  // JWT
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, "[REDACTED]"],
  // key 串
  [/\b(?:sk|ak|key|cpa|cpk|tok)[-_][A-Za-z0-9_-]{8,}\b/gi, "[REDACTED]"],
  // mobile:手机号:令牌 / pc:手机号:令牌
  [/\b((?:mobile|pc):)[^\s:,;"'}]+:[^\s,;"'}]+/gi, "$1[REDACTED]:[REDACTED]"],
  // 手机号留前三位与后四位
  [/\+?86[- ]?(1[3-9]\d)\d{4}(\d{4})\b/g, "$1****$2"],
  [/(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, "$1****$2"],
]

const SECRET_HEADER_NAME = /authorization|token|openid|cookie|secret|password|api-?key|signature|security-token/i

function headerEntriesOf(headers) {
  if (!headers) return []
  if (typeof headers.forEach === "function" && !Array.isArray(headers)) {
    const entries = []
    headers.forEach((value, name) => entries.push([name, value]))
    return entries
  }
  if (Array.isArray(headers)) return headers.map((entry) => [entry[0], entry[1]])
  return Object.entries(headers)
}

/** 把文本里的凭据与手机号抹掉；非字符串先转字符串。 */
export function redactText(value) {
  let text = typeof value === "string" ? value : String(value ?? "")
  for (const [pattern, replacement] of REDACT_RULES) text = text.replace(pattern, replacement)
  return text
}

/** 单行摘要：合并空白、脱敏、按长度截断（默认 300）。 */
export function redactSummary(value, maxLength = 300) {
  const text = redactText(value).replace(/\s+/g, " ").trim()
  const limit = Number(maxLength) > 0 ? Number(maxLength) : 300
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** 响应头脱敏：敏感头整值打码，其余头做文本脱敏后保留。 */
export function redactHeaders(headers = {}) {
  const out = {}
  for (const [rawName, rawValue] of headerEntriesOf(headers)) {
    const name = String(rawName)
    out[name] = SECRET_HEADER_NAME.test(name) ? "[REDACTED]" : redactText(rawValue)
  }
  return out
}

export const _internal = { REDACT_RULES, SECRET_HEADER_NAME }
