// Read-only live probe through the local 3426 shim.
// It only performs GET /v1/models; it never sends a chat/completions request and never
// consumes credits. Without --run it prints the plan and exits without touching the network.
// Rule: always go through 3426; never call 3425 directly.
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

export const DEFAULT_BASE = "http://127.0.0.1:3426"
export const DIRECT_GATEWAY_PORT = "3425"
export const PROVIDER_PREFIXES = ["codearts/", "officeace/"]

/** True when the base points at the gateway's own 3425 port instead of the 3426 shim. */
export function isDirectGatewayBase(base) {
  try {
    const url = new URL(String(base))
    return url.port === DIRECT_GATEWAY_PORT
  } catch {
    return false
  }
}

export function modelIdsOf(payload) {
  const rows = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload)
        ? payload
        : []
  return rows
    .map((row) => String(typeof row === "string" ? row : row?.id ?? row?.name ?? "").trim())
    .filter(Boolean)
}

export function filterProviderModels(payload, prefixes = PROVIDER_PREFIXES) {
  const ids = modelIdsOf(payload)
  return {
    all: ids,
    codearts: ids.filter((id) => id.startsWith("codearts/")),
    officeace: ids.filter((id) => id.startsWith("officeace/")),
    other: ids.filter((id) => !prefixes.some((prefix) => id.startsWith(prefix))),
  }
}

export function planText(base = DEFAULT_BASE) {
  return [
    "probe-live: read-only check through the local 3426 shim.",
    `base: ${base}`,
    "request: GET /v1/models (no chat/completions, no credits consumed)",
    "rule: always go through 3426; never call 3425 directly.",
    "run manually only; not part of npm test or CI.",
    "usage: node scripts/probe-live.mjs --run [--base http://127.0.0.1:3426]",
  ].join("\n")
}

export async function probeLive({ base = DEFAULT_BASE, run = false, fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  if (isDirectGatewayBase(base)) {
    return { ran: false, ok: false, error: "refuse: never call 3425 directly; use the 3426 shim", base }
  }
  if (!run) return { ran: false, ok: true, plan: planText(base), models: [], codearts: [], officeace: [] }
  const url = `${String(base).replace(/\/+$/, "")}/v1/models`
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {}
  const grouped = filterProviderModels(payload)
  return {
    ran: true,
    ok: response.ok && grouped.codearts.length + grouped.officeace.length > 0,
    status: response.status,
    url,
    models: [...grouped.codearts, ...grouped.officeace],
    codearts: grouped.codearts,
    officeace: grouped.officeace,
    otherCount: grouped.other.length,
  }
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isDirectRun) {
  const args = process.argv.slice(2)
  if (args.includes("--help") || args.includes("-h")) {
    console.log(planText())
    process.exit(0)
  }
  let base = DEFAULT_BASE
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--base" && args[index + 1]) base = args[index + 1]
  }
  const run = args.includes("--run")
  try {
    const result = await probeLive({ base, run })
    if (result.error) {
      console.log(`PROBE_REFUSED ${result.error}`)
      process.exit(2)
    }
    if (!result.ran) {
      console.log(result.plan)
      process.exit(0)
    }
    console.log(`status=${result.status} url=${result.url} codearts=${result.codearts.length} officeace=${result.officeace.length}`)
    for (const id of result.models) console.log(`  ${id}`)
    if (!result.ok) process.exit(1)
  } catch (error) {
    console.log(`PROBE_FAILED ${error?.name ?? ""} ${String(error?.message ?? error).slice(0, 160)}`)
    process.exit(1)
  }
}
