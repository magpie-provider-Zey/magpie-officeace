// Read-only local health check. Never sends network requests and never prints credentials.
// Usage: node scripts/doctor.mjs [--root <plugin-dir>] [--home <home-dir>]
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

function addCheck(checks, condition, label, reason) {
  checks.push({ label, ok: Boolean(condition), reason: condition ? "" : reason })
}

export function versionAtLeast(actual, minimum) {
  const parse = (value) => String(value).split(".").map((part) => Number.parseInt(part, 10) || 0)
  const left = parse(actual)
  const right = parse(minimum)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0
    const b = right[index] ?? 0
    if (a !== b) return a > b
  }
  return true
}

function storeFilesOf(home, env) {
  const files = [
    join(env.XDG_CONFIG_HOME || join(home, ".config"), "magpie", "plugin-auth.json"),
    join(home, ".config", "magpie", "plugin-auth.json"),
  ]
  if (env.APPDATA) files.push(join(env.APPDATA, "magpie", "plugin-auth.json"))
  return [...new Set(files)]
}

const offlineFetch = async () => {
  throw new Error("doctor is offline")
}

export async function runDoctor({
  root = process.cwd(),
  home = homedir(),
  env = process.env,
  nodeVersion = process.versions.node,
  now = Date.now,
} = {}) {
  const checks = []
  const failures = []
  const add = (condition, label, reason) => {
    addCheck(checks, condition, label, reason)
    if (!condition) failures.push(`${label} | ${reason}`)
  }

  add(versionAtLeast(nodeVersion, "22.19.0"), "Node 版本满足 >=22.19.0", `当前 ${nodeVersion}`)

  const pkgPath = join(root, "package.json")
  add(existsSync(pkgPath), "package.json 存在", pkgPath)
  let pkg = {}
  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
      add(true, "package.json 可解析", "")
    } catch (error) {
      add(false, "package.json 可解析", String(error?.message ?? error))
    }
  }
  add(pkg.name === "magpie-officeace", "包名是 magpie-officeace", String(pkg.name ?? ""))
  add(/^\d+\.\d+\.\d+/.test(pkg.version ?? ""), "version 是语义化版本", String(pkg.version ?? ""))
  add(pkg.type === "module", "type 是 module", "magpie 用 import() 加载")
  const scripts = pkg.scripts ?? {}
  for (const name of ["test", "check", "check:ua", "doctor", "probe"]) {
    add(typeof scripts[name] === "string" && scripts[name].length > 0, `package.json scripts.${name} 存在`, "缺 npm 入口")
  }

  const requiredFiles = [
    "index.mjs",
    "README.md",
    "CHANGELOG.md",
    "NOTICE.md",
    "docs/internals.md",
    "src/redact.mjs",
    "src/auto-maintenance.mjs",
    "src/codearts/index.mjs",
    "src/codearts/invite.mjs",
    "scripts/check-ua.mjs",
    "scripts/doctor.mjs",
    "scripts/probe-live.mjs",
  ]
  for (const rel of requiredFiles) add(existsSync(join(root, rel)), `文件存在：${rel}`, "缺少工程文件")

  const testsDir = join(root, "tests")
  const testFiles = existsSync(testsDir) ? readdirSync(testsDir).filter((name) => name.endsWith(".test.mjs")) : []
  add(testFiles.length >= 21, `测试文件数 >= 21（当前 ${testFiles.length}）`, "既有 21 个测试文件是资产")
  add(existsSync(join(testsDir, "redact.test.mjs")) && existsSync(join(testsDir, "r3-hardening.test.mjs")), "新增测试文件存在", "缺 redact / r3-hardening 测试")

  let entryPath = join(root, String(pkg.main ?? "index.mjs"))
  let entryLoaded = null
  if (existsSync(entryPath)) {
    try {
      entryLoaded = await import(pathToFileURL(entryPath).href)
      add(true, "入口可 import", "")
    } catch (error) {
      add(false, "入口可 import", String(error?.message ?? error))
    }
  }
  if (entryLoaded) {
    add(typeof entryLoaded.OfficeAceAuthPlugin === "function", "导出 OfficeAceAuthPlugin", "入口未导出")
    add(typeof entryLoaded.CodeArtsAuthPlugin === "function", "导出 CodeArtsAuthPlugin", "入口未导出")
    try {
      const options = { fetch: offlineFetch, authFile: join(home, ".config", "magpie", "doctor-none.json") }
      const office = await entryLoaded.OfficeAceAuthPlugin({ client: {} }, options)
      const codearts = await entryLoaded.CodeArtsAuthPlugin({ client: {} }, { fetch: offlineFetch })
      add(Boolean(office?.config && office?.auth && office?.provider), "OfficeAce 插件钩子齐全", "缺 config/auth/provider")
      add(typeof office?.auth?.refresh === "function" && typeof office?.auth?.checkin === "function", "OfficeAce auth.refresh/checkin 存在", "钩子缺失")
      add(Boolean(codearts?.config && codearts?.auth && codearts?.provider), "CodeArts 插件钩子齐全", "缺 config/auth/provider")
      add(typeof codearts?.auth?.refresh === "function" && typeof codearts?.auth?.checkin === "function", "CodeArts auth.refresh/checkin 存在", "钩子缺失")
      const officeCfg = {}
      await office.config(officeCfg)
      const officeModels = officeCfg.provider?.officeace?.models ?? {}
      add(Object.keys(officeModels).length === 9, "OfficeAce 静态配置 8 个实发可用模型 + 钉入的 kimi-k3.2-flash", "静态模型表缺失或数量不符")
      const officeNameOk = Object.values(officeModels).every((m) => {
        const key = (v) => String(v ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")
        return key(m?.name).includes(key(m?.id))
      })
      add(officeNameOk, "OfficeAce 静态模型显示名包含公开 id 字母数字", "显示名会触发 raw id 暴露")
      add(officeModels["glm-5.3"]?.limit?.context === 1_000_000 && officeModels["glm-5.3"]?.tag === undefined, "OfficeAce >=1M 归一为 1,000,000 且无上下文 tag", JSON.stringify(officeModels["glm-5.3"]?.limit ?? {}))
      add(officeModels["glm-5.3-flash"]?.limit?.context === 1_000_000 && officeModels["glm-5.3-flash"]?.tag === undefined, "OfficeAce >=1M 归一为 1,000,000 且无上下文 tag", JSON.stringify(officeModels["glm-5.3-flash"] ?? {}))
      add(officeModels["kimi-k3.1-pro-highspeed"]?.limit?.context === 1_000_000 && officeModels["kimi-k3.1-pro-highspeed"]?.name === "Kimi K3.1 Pro Highspeed", "OfficeAce kimi-k3.1-pro-highspeed 有 1M 上下文（不出现 1.0M）且显示名规范", JSON.stringify(officeModels["kimi-k3.1-pro-highspeed"] ?? {}))
      add(officeModels["openpangu-2.1-pro"]?.name === "OpenPangu-2.1-Pro" && officeModels["openpangu-2.1-pro"]?.tag === "524K", "OfficeAce openpangu-2.1-pro 显示名规范且带 524K tag", JSON.stringify(officeModels["openpangu-2.1-pro"] ?? {}))
      add(officeModels["glm-5.4"]?.limit?.context === 1_000_000, "OfficeAce glm-5.4 静态条目带 1M 上下文", JSON.stringify(officeModels["glm-5.4"] ?? {}))
      add(officeModels["glm-5.4"]?.attachment === true, "OfficeAce glm-5.4 声明图像能力（华为云 MaaS 模型列表 2026-12-23）", JSON.stringify(officeModels["glm-5.4"]?.modalities ?? {}))
      add(officeModels["kimi-k3.2-flash"]?.limit?.context === 1_000_000 && officeModels["kimi-k3.2-flash"]?.name === "Kimi K3.2 Flash", "OfficeAce kimi-k3.2-flash 钉入静态表且带 1M 上下文", JSON.stringify(officeModels["kimi-k3.2-flash"] ?? {}))
      add(officeModels["deepseek-v4.1-flash-1017"]?.limit?.context === 1_000_000, "OfficeAce 1,048,576 归一为 1,000,000（前端显示 1M）", JSON.stringify(officeModels["deepseek-v4.1-flash-1017"]?.limit ?? {}))
      add(officeModels["deepseek-v4.1-flash-1017"]?.api?.id === "deepseek-v4.1-flash-1017", "OfficeAce 公开 id 带日期，api.id 直接是上游真 id 1017（旧裸 id 上游 429）", JSON.stringify(officeModels["deepseek-v4.1-flash-1017"]?.api ?? {}))
      add(officeModels["glm-5.1"] === undefined && officeModels["deepseek-v4-flash-0731"] === undefined, "OfficeAce 过时模型（glm-5.1 / 0731）不进静态表", JSON.stringify(Object.keys(officeModels)))
      const dsv41 = officeModels["deepseek-v4.1-flash-1017"]
      add(
        dsv41?.attachment === true && dsv41?.capabilities?.input?.image === true && dsv41?.modalities?.input?.includes("image"),
        "OfficeAce DeepSeek-V4.1-Flash-1017 声明图片输入",
        JSON.stringify({ attachment: dsv41?.attachment, input: dsv41?.capabilities?.input, modalities: dsv41?.modalities }),
      )
      add(
        JSON.stringify(Object.keys(dsv41?.variants ?? {}).sort()) === JSON.stringify(["high", "low", "max", "none"])
          && JSON.stringify(dsv41?.capabilities?.efforts) === JSON.stringify(["none", "low", "high", "max"]),
        "OfficeAce DeepSeek-V4.1-Flash-1017 思考档与官方一致（none/low/high/max）",
        JSON.stringify({ variants: dsv41?.variants, efforts: dsv41?.capabilities?.efforts }),
      )
      add(
        officeModels["glm-5.1"] === undefined
          && officeModels["glm-5.3"]?.variants?.none === undefined
          && officeModels["kimi-k3"]?.capabilities?.input?.image === true,
        "OfficeAce GLM-5.3 不提供关闭档，Kimi-K3 声明图片输入；过时模型已移除",
        JSON.stringify({ glm51: officeModels["glm-5.1"], glm53: officeModels["glm-5.3"]?.variants }),
      )
      add(Object.values(officeModels).every((m) => m?.limit?.output === undefined), "OfficeAce 静态模型不猜输出上限", "上游无输出来源时不能猜 128K")
      const codeCfg = {}
      await codearts.config(codeCfg)
      const codeModels = codeCfg.provider?.codearts?.models ?? {}
      add(Object.keys(codeModels).length >= 8, "CodeArts 静态配置至少 8 个模型", "静态模型表缺失")
      add(codeModels["GLM-5.2"]?.limit?.context === 202752 && codeModels["GLM-5.2"]?.tag === "203K", "CodeArts <1M 保留真实 context 并带 K tag（203K）", JSON.stringify(codeModels["GLM-5.2"]?.limit ?? {}))
      add(codeModels["glm-5.3-flash"]?.limit?.context === 1_000_000 && codeModels["glm-5.3-flash"]?.tag === undefined, "CodeArts >=1M 归一为 1,000,000 且无上下文 tag", JSON.stringify(codeModels["glm-5.3-flash"] ?? {}))
      add(codeModels["GLM-5.1"]?.limit?.context === undefined, "CodeArts 无真实 context 的模型不写 context", JSON.stringify(codeModels["GLM-5.1"]?.limit ?? {}))
      add(
        codeModels["GLM-5.2"]?.reasoning === true
          && codeModels["glm-5.3-flash"]?.reasoning === false
          && codeModels["GLM-5.2"]?.variants === undefined,
        "CodeArts 静态模型声明思考能力、GLM-5.3 固定关闭且不伪造档位",
        JSON.stringify({ glm52: codeModels["GLM-5.2"], glm53flash: codeModels["glm-5.3-flash"] }),
      )
      add(codearts.auth.maxConcurrency <= 3 && codearts.auth.maxConcurrency >= 1, "CodeArts maxConcurrency 不超过供应商 3 会话", String(codearts.auth.maxConcurrency))
      add(codearts.auth.methods.length === 1 && codearts.auth.methods[0].type === "oauth", "CodeArts 登录方式为 OAuth", "methods 不符合")
    } catch (error) {
      add(false, "插件工厂离线构建", String(error?.message ?? error))
    }
  }

  const autoMaintenancePath = join(root, "src", "auto-maintenance.mjs")
  if (existsSync(autoMaintenancePath)) {
    try {
      const auto = await import(pathToFileURL(autoMaintenancePath).href)
      add(auto.isAutoMaintenanceScheduled() === false, "自动更新默认不排期（options.autoUpdate 才开启）", "默认应关闭自动更新")
      const off = auto.initAutoMaintenance({ id: "officeace" }, {})
      add(off?.skipped === "disabled", "initAutoMaintenance 默认返回 disabled", JSON.stringify(off))
    } catch (error) {
      add(false, "auto-maintenance 可加载", String(error?.message ?? error))
    }
  }

  const autoRenewPath = join(root, "src", "auto-renew.mjs")
  if (existsSync(autoRenewPath)) {
    try {
      const ar = await import(pathToFileURL(autoRenewPath).href)
      add(ar.autoRenewEnabled({}, {}) === false, "自动续费默认关闭（界面开关、options.autoRenew 或环境变量才开启）", "默认应关闭自动续费")
      add(ar.autoRenewEnabled({ autoRenew: true }, {}) === true, "自动续费可显式开启", "显式开启未生效")
      add(
        ar.autoRenewEnabled({ autoRenew: true }, { MAGPIE_OFFICEACE_NO_AUTO_RENEW: "1" }) === false,
        "自动续费 kill switch 生效",
        "kill switch 未生效",
      )
      add(ar.AUTO_RENEW_OPTION_KEY === "auto_renew", "自动续费界面开关键为 auto_renew", String(ar.AUTO_RENEW_OPTION_KEY))
      add(
        ar.autoRenewEnabled({}, {}, true) === true && ar.autoRenewEnabled({}, { MAGPIE_OFFICEACE_NO_AUTO_RENEW: "1" }, true) === false,
        "自动续费界面开关可开启且受 kill switch 约束",
        "界面开关未生效",
      )
    } catch (error) {
      add(false, "auto-renew 模块可加载", String(error?.message ?? error))
    }
  }

  const redactPath = join(root, "src", "redact.mjs")
  if (existsSync(redactPath)) {
    try {
      const redact = await import(pathToFileURL(redactPath).href)
      const masked = redact.redactText("Authorization: Bearer abcdef1234567890")
      add(!masked.includes("abcdef1234567890") && masked.includes("[REDACTED]"), "redactText 可用", "脱敏规则异常")
      const fields = redact.redactText('{"secret_access_key":"SK-LEAK-123456789","security_token":"ST-LEAK-123456789"}')
      add(!fields.includes("SK-LEAK-123456789") && !fields.includes("ST-LEAK-123456789"), "redactText 覆盖华为云凭据字段", "字段未脱敏")
      const phone = redact.redactText("账号 13800138000")
      add(phone.includes("138****8000") && !phone.includes("13800138000"), "redactText 手机号打码", phone)
    } catch (error) {
      add(false, "redact 模块可加载", String(error?.message ?? error))
    }
  }

  {
    try {
      const mod = await import(pathToFileURL(join(root, "src", "codearts", "index.mjs")).href)
      const x = mod._internal
      add(x.echoedModelOf("GLM-5.2", "codearts/GLM-5.2") === "codearts/GLM-5.2", "echoedModelOf 等价回显", "回显规则异常")
      add(x.echoedModelOf("other-model", "GLM-5.2") === "GLM-5.2", "echoedModelOf 未知/raw id 也统一回显请求公开 id", "未知模型不应透传 raw id")
      add(x.echoedModelOf("deepseek-v4-flash", "deepseek-v4-flash-0731") === "deepseek-v4-flash-0731", "echoedModelOf 日期别名归一到请求 id", "日期别名 raw id 泄漏")
      add(x.retryAfterMsOf("120") === 120000, "retryAfterMsOf 秒数解析", String(x.retryAfterMsOf("120")))
      const dateMs = x.retryAfterMsOf(new Date(now() + 90_000).toUTCString(), now())
      add(dateMs >= 89_000 && dateMs <= 91_000, "retryAfterMsOf HTTP 日期解析", String(dateMs))
      add(x.hintForFailure(403, { text: "risk control" })?.category === "risk_control", "403 风控分类", "分类缺失")
      add(x.hintForFailure(403, { text: "content policy" })?.category === "content_filtered", "403 内容过滤分类", "分类缺失")
      add(x.hintForFailure(403, { text: "access denied" })?.category === "permission_denied", "403 权限分类", "分类缺失")
      add(x.hintForFailure(400, { text: "captcha required" })?.category === "captcha_required", "验证码如实上报", "缺少 captcha 分类")
      add(x.HINT_CAPTCHA.includes("不代"), "captcha hint 写明不代解", x.HINT_CAPTCHA)
    } catch (error) {
      add(false, "codearts 内部规则可加载", String(error?.message ?? error))
    }
  }

  const uaScript = join(root, "scripts", "check-ua.mjs")
  if (existsSync(uaScript)) {
    try {
      const ua = await import(pathToFileURL(uaScript).href)
      const rows = ua.scanUserAgents(root)
      const fails = rows.filter((row) => row.level === "fail")
      const warns = rows.filter((row) => row.level === "warn")
      add(fails.length === 0, `出站 UA 检查失败 0（警告 ${warns.length}）`, fails.map((row) => `${row.file}:${row.line}`).join(", "))
    } catch (error) {
      add(false, "check-ua 可加载", String(error?.message ?? error))
    }
  }

  const storeFile = storeFilesOf(home, env).find((file) => existsSync(file))
  if (!storeFile) {
    add(true, "账号库只读检查（未找到文件，跳过）", "")
  } else {
    try {
      const store = JSON.parse(readFileSync(storeFile, "utf8"))
      const officeKeys = Object.keys(store).filter((key) => key === "officeace" || key.startsWith("officeace#"))
      const codeKeys = Object.keys(store).filter((key) => key === "codearts" || key.startsWith("codearts#"))
      const at = now()
      let expired = 0
      let soon = 0
      for (const key of [...officeKeys, ...codeKeys]) {
        const expires = Number(store[key]?.expires)
        if (Number.isFinite(expires) && expires > 0) {
          if (expires <= at) expired += 1
          else if (expires <= at + 7 * 24 * 60 * 60 * 1000) soon += 1
        }
      }
      add(officeKeys.length + codeKeys.length > 0, `账号库只读检查：officeace ${officeKeys.length} 个、codearts ${codeKeys.length} 个（过期 ${expired}，7 天内到期 ${soon}）`, "账号库没有这两个渠道的账号")
    } catch {
      add(false, "账号库只读检查", "读取失败（内容未输出）")
    }
  }

  return { checks, failures }
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isDirectRun) {
  let root = process.cwd()
  let home = homedir()
  const args = process.argv.slice(2)
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--root" && args[index + 1]) root = args[index + 1]
    if (args[index] === "--home" && args[index + 1]) home = args[index + 1]
  }
  const { checks, failures } = await runDoctor({ root, home })
  for (const check of checks) {
    console.log(`${check.ok ? "✓" : "✗"} ${check.label}${check.ok ? "" : ` | ${check.reason}`}`)
  }
  console.log(`\n通过 ${checks.filter((item) => item.ok).length} · 失败 ${failures.length}`)
  if (failures.length > 0) process.exit(1)
}
