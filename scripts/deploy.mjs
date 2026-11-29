#!/usr/bin/env node
// 一键部署：环境 → 配置 → 登录 → 模型 → 自检 → 起服务。
// 面向自动化（AI agent）：全程非交互，失败给退出码，成功给一行 DEPLOY_RESULT JSON。
//
//   node scripts/deploy.mjs                 自动复用桌面登录态并起服务
//   node scripts/deploy.mjs --check         只自检，不起服务
//   node scripts/deploy.mjs --port 9000 --key abc
//   node scripts/deploy.mjs --cookie "BDUSS=..; bce-sessionid=.."
//   node scripts/deploy.mjs --json          末尾输出机器可读结果
import { mkdirSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { loadConfig, VERSION, isLoopbackAddress } from "../src/config.mjs"
import { createLogger } from "../src/log.mjs"
import { createConsole } from "../src/console.mjs"
import { createAccountStore, defaultStoreFile } from "../src/store.mjs"
import { cookieHeaderOf, missingRequired, parseCookieString, readDesktopLogin, toAccount } from "../src/auth.mjs"
import { loadCatalog } from "../src/models.mjs"
import { fetchQuota, fetchUserInfo } from "../src/usage.mjs"
import { startServer } from "../src/server.mjs"

const flags = parseArgs(process.argv.slice(2))
const CHECK_ONLY = Boolean(flags.check)
const JSON_OUT = Boolean(flags.json)
const result = { ok: false, version: VERSION, steps: [], endpoint: null, account: null, models: 0, errors: [] }

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith("--")) continue
    const eq = arg.indexOf("=")
    if (eq > 0) out[arg.slice(2, eq)] = arg.slice(eq + 1)
    else {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith("--")) { out[arg.slice(2)] = next; i++ }
      else out[arg.slice(2)] = true
    }
  }
  return out
}

function step(name, ok, detail) {
  result.steps.push({ name, ok, detail })
  const mark = ok ? "✓" : "✗"
  console.log("  " + mark + " " + name.padEnd(6, " ") + " " + detail)
  if (!ok) result.errors.push(name + ": " + detail)
}

function fail(message, code = 1) {
  result.ok = false
  result.errors.push(message)
  if (JSON_OUT) console.log("DEPLOY_RESULT " + JSON.stringify(result))
  console.error("\n部署中止: " + message)
  process.exit(code)
}

function dirHasFiles(dir) {
  try {
    return readdirSync(dir).length > 0
  } catch {
    return false
  }
}

// ---- 1. 环境 ----
const major = Number.parseInt(process.versions.node.split(".")[0], 10)
console.log("dumate-proxy v" + VERSION + " · 一键部署\n")
step("环境", major >= 20, "Node " + process.version + (major >= 20 ? "" : "（需要 >= 20）"))
if (major < 20) fail("Node 版本过低，请升级到 20 或更高")

// ---- 2. 配置 ----
let cfg
try {
  cfg = loadConfig({
    overrides: {
      ...(flags.port ? { port: Number(flags.port) } : {}),
      ...(flags.host ? { host: String(flags.host) } : {}),
      ...(flags.key ? { key: String(flags.key) } : {}),
      ...(flags["data-dir"] ? { dataDir: String(flags["data-dir"]) } : {}),
      ...(flags.quiet ? { quiet: true } : {}),
    },
  })
} catch (err) {
  fail(err?.message ?? String(err))
}
if (!isLoopbackAddress(cfg.host) && !cfg.key) fail("绑定非回环地址必须同时给 --key")
try {
  mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 })
} catch (err) {
  fail("数据目录不可写: " + (err?.message ?? err))
}
step("配置", true, cfg.host + ":" + cfg.port + " · " + cfg.dataDir + " · 密钥 " + (cfg.key ? "已设置" : "未设（仅本机）"))

const logger = createLogger({ size: cfg.logSize, quiet: true })
const consoleApi = createConsole({ base: cfg.consoleBase, ua: cfg.ua, timeoutMs: cfg.consoleTimeoutMs })
const store = createAccountStore({ file: defaultStoreFile(cfg.dataDir), logger })

// ---- 3. 登录 ----
async function ensureAccount() {
  if (flags.cookie && typeof flags.cookie === "string") {
    const cookies = parseCookieString(flags.cookie)
    const missing = missingRequired(cookies)
    if (missing.length) fail("--cookie 缺少关键字段: " + missing.join(", "))
    const info = await fetchUserInfo(consoleApi, cookieHeaderOf(cookies)).catch((err) => {
      fail("Cookie 校验失败: " + (err?.message ?? err))
    })
    const account = toAccount({ cookies, accountId: info.accountId, name: info.name, source: "browser" })
    store.add(account)
    store.activate(account.id)
    return { account, via: "命令行 Cookie" }
  }

  const existing = store.pick()
  if (existing) return { account: existing, via: "已有账号" }

  try {
    const login = readDesktopLogin()
    const info = await fetchUserInfo(consoleApi, cookieHeaderOf(login.cookies)).catch(() => null)
    const account = toAccount({
      cookies: login.cookies,
      accountId: info?.accountId || login.accountId,
      name: info?.name || login.name,
      source: "desktop",
    })
    store.add(account)
    store.activate(account.id)
    return { account, via: "桌面端登录态" }
  } catch (err) {
    fail(
      "没有可用登录态（" + (err?.message ?? err) + "）。两条路：1) 先登录百度搭子客户端再重跑；" +
        "2) 用 --cookie \"BDUSS=..; bce-sessionid=..\" 传入 console.bce.baidu.com 请求头里的整行 Cookie",
      2,
    )
  }
}

const { account, via } = await ensureAccount()
const view = store.view(account)
result.account = view
step("登录", true, via + " · " + (view.name || view.accountId || view.id) + " · " + view.cookieCount + " 条 Cookie")

// ---- 4. 模型 ----
const catalogState = loadCatalog({ snapshotPath: join(cfg.dataDir, "catalog.snapshot.json") })
const modelCount = Object.keys(catalogState.catalog.models).length
result.models = modelCount
if (!modelCount) fail("模型清单为空：检查 opencode.json 是否存在，或设置 DUMATE_OPENCODE_CONFIG")
step("模型", true, modelCount + " 个入口 · 来源 " + catalogState.source)

// ---- 5. 自检 ----
let quotaLine = "跳过（未联网）"
try {
  const quota = await fetchQuota(consoleApi, cookieHeaderOf(account.cookies))
  quotaLine = "剩余 " + quota.remaining.toFixed(2) + " / " + quota.total.toFixed(2) + " 积分"
  if (quota.bonus) quotaLine += " · 签到 " + quota.bonus.days + " 天"
} catch (err) {
  quotaLine = "积分接口暂不可用（" + (err?.message ?? err) + "），不影响部署"
}
step("自检", true, quotaLine)

if (CHECK_ONLY) {
  result.ok = true
  result.endpoint = "http://" + cfg.host + ":" + cfg.port + "/v1"
  console.log("\n自检完成，未启动服务。")
  if (JSON_OUT) console.log("DEPLOY_RESULT " + JSON.stringify(result))
  process.exit(0)
}

// ---- 起服务 ----
const app = await startServer({ cfg, logger, store, catalogInfo: catalogState })
result.endpoint = app.url + "/v1"
result.ok = true

async function selfTest() {
  const health = await fetch(app.url + "/health").then((r) => r.json()).catch(() => null)
  const models = await fetch(app.url + "/v1/models", { headers: { Authorization: "Bearer " + (cfg.key || "local") } })
    .then((r) => r.json())
    .catch(() => null)
  return { health, models }
}

const { health, models } = await selfTest()
step("服务", Boolean(health?.ok), app.url + " · health " + (health?.ok ? "ok" : "失败"))
step("接口", Boolean(models?.data?.length), "/v1/models 返回 " + (models?.data?.length ?? 0) + " 个模型")

console.log("")
console.log("  就绪    " + result.endpoint)
console.log("  面板    " + app.url + "/")
console.log("  密钥    " + (cfg.key ? "Bearer " + "<你的 KEY>" : "未设置（只接受本机请求）"))
console.log("  停止    Ctrl+C")
console.log("")
if (JSON_OUT) console.log("DEPLOY_RESULT " + JSON.stringify(result))

process.on("SIGINT", async () => {
  console.log("\n正在退出…")
  await app.close()
  process.exit(0)
})
