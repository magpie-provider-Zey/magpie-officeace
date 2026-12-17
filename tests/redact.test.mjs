// src/redact.mjs：错误文案 / 上游正文摘要 / 日志 / 响应头脱敏。
import test from "node:test"
import assert from "node:assert/strict"

import { redactHeaders, redactSummary, redactText } from "../src/redact.mjs"

test("redactText：Bearer、Basic、JWT、sk-/ak-/key- 与签名串都抹掉", () => {
  const bearer = redactText("Authorization: Bearer abcdef1234567890")
  assert.equal(bearer, "Authorization: [REDACTED]")
  assert.ok(!bearer.includes("abcdef1234567890"))

  const bearerOnly = redactText("请带 Bearer abcdef1234567890 重试")
  assert.equal(bearerOnly, "请带 Bearer [REDACTED] 重试")

  const basic = redactText("Basic YWJjZGVmZ2hpamtsbW5vcA==")
  assert.equal(basic, "Basic [REDACTED]")

  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"
  const jwtText = redactText(`令牌 ${jwt} 已泄露`)
  assert.ok(!jwtText.includes(jwt))
  assert.match(jwtText, /\[REDACTED\]/)

  const keyText = redactText("key=sk-proj-1234567890abcdef")
  assert.ok(!keyText.includes("sk-proj-1234567890abcdef"))

  const signed = redactText("SDK-HMAC-SHA256 Access=AKLEAK123456,SignedHeaders=host,Signature=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
  assert.ok(!signed.includes("AKLEAK123456"))
  assert.ok(!signed.includes("0123456789abcdef0123456789abcdef"))
})

test("redactText：华为云 snake_case 与 camelCase 凭据字段整段打码", () => {
  const json = JSON.stringify({
    access_key_id: "AK-LEAK-0001",
    secret_access_key: "SK-LEAK-0001",
    security_token: "ST-LEAK-0001",
    refresh_token: "RT-LEAK-0001",
    code_verifier: "verifier-leak-0001",
    dpop_private_key_jwk: { kty: "EC", d: "DPOP-PRIVATE-D-FRAGMENT", x: "DPOP-X-FRAGMENT" },
    modelAppKey: "APPKEY-LEAK-0001",
    modelAppSecret: "APPSECRET-LEAK-0001",
    securityToken: "ST-CAMEL-LEAK",
    refreshToken: "RT-CAMEL-LEAK",
  })
  const out = redactText(json)
  for (const secret of [
    "AK-LEAK-0001",
    "SK-LEAK-0001",
    "ST-LEAK-0001",
    "RT-LEAK-0001",
    "verifier-leak-0001",
    "APPKEY-LEAK-0001",
    "APPSECRET-LEAK-0001",
    "ST-CAMEL-LEAK",
    "RT-CAMEL-LEAK",
    "DPOP-PRIVATE-D-FRAGMENT",
    "DPOP-X-FRAGMENT",
  ]) {
    assert.ok(!out.includes(secret), `leaked: ${secret}`)
  }
  assert.match(out, /\[REDACTED\]/)
})

test("redactText：普通业务文案不改动，手机号只留前三位与后四位", () => {
  const ordinary = '{"error_code":"InferHub.4004.200","error_msg":"benefit not found"}'
  assert.equal(redactText(ordinary), ordinary)

  const masked = redactText("账号 13800138000 已登录，备用 +86 13912345678")
  assert.ok(!masked.includes("13800138000"))
  assert.ok(!masked.includes("13912345678"))
  assert.match(masked, /138\*\*\*\*8000/)
  assert.match(masked, /139\*\*\*\*5678/)
})

test("redactSummary：合并空白、脱敏并按长度截断", () => {
  const summary = redactSummary("第一行\n\n第二行   Bearer abcdef1234567890", 20)
  assert.ok(summary.length <= 21)
  assert.ok(summary.endsWith("…"))
  assert.ok(!summary.includes("abcdef1234567890"))
  assert.equal(redactSummary("a\n b"), "a b")
})

test("redactHeaders：敏感头整值打码，其余头脱敏文本后保留", () => {
  const headers = new Headers({
    Authorization: "Bearer secret-abcdef123456",
    Cookie: "token=abcdef123456",
    "X-Security-Token": "ST-SECRET",
    "X-Request-Id": "req-13800138000",
  })
  const out = redactHeaders(headers)
  assert.equal(out.authorization, "[REDACTED]")
  assert.equal(out.cookie, "[REDACTED]")
  assert.equal(out["x-security-token"], "[REDACTED]")
  assert.ok(!out["x-request-id"].includes("13800138000"))
  assert.match(out["x-request-id"], /138\*\*\*\*8000/)
})
