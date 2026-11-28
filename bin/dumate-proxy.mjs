#!/usr/bin/env node
// CLI：serve / doctor / status / models / checkin / login / config
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { DUMATE_UA, VERSION, describeConfig, loadConfig } from "../src/config.mjs"
import { createLogger } from "../src/log.mjs"
import { createConsole } from "../src/console.mjs"
import { createAccountStore, defaultStoreFile } from "../src/store.mjs"
import { cookieHeaderOf, extractCsrfToken, parseCookieString, readDesktopLogin, toAccount } from "../src/auth.mjs"
import { loadCatalog } from "../src/models.mjs"
import { fetchQuota, fetchUserInfo, runCheckin } from "../src/usage.mjs"
import { runDoctor, formatDoctor } from "../src/doctor.mjs"

function parseArgs(argv) {
  const flags = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--") {
      flags._.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=")
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1)
        continue
      }
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next
        i++
      } else {
        flags[key] = true
      }
      continue
    }
    flags._.push(arg)
  }
  return flags
}

function buildConfig(flags) {
  const overrides = {}
  if (flags.host) overrides.host = String(flags.host)
  if (flags.port) overrides.port = Number(flags.port)
  if (flags.key !== undefined && flags.key !== true) overrides.key = String(flags.key)
  if (flags["data-dir"]) overrides.dataDir = String(flags["data-dir"])
  return loadConfig({ overrides })
}

function table(rows, headers) {
  const widths = headers.map((h, i) => Math.max(String(h).length, ...rows.map((r) => String(r[i] ?? "").length)))
  const line = (cells) => cells.map((c, i) => String(c ?? "").padEnd(widths[i])).join("  ")
  return [line(headers), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(line)].join("\n")
}

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  const command = flags._[0] ?? (flags.help || flags.h ? "help" : "serve")
  const cfg = buildConfig(flags)
  const logger = createLogger({ size: cfg.logSize, quiet: cfg.quiet })
  mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 })
  const store = createAccountStore({ file: defaultStoreFile(cfg.dataDir), logger })
  const consoleApi = createConsole({ base: cfg.consoleBase, ua: cfg.ua, timeoutMs: cfg.consoleTimeoutMs })

  if (command === "help" || command === "--help") {
    console.log([
      "dumate-proxy v" + VERSION,
      "",
      "用法: dumate-proxy <command> [options]",
      "",
      "  serve                 启动 HTTP 代理（默认命令）",
      "  doctor [--net]        自检：路径 / 解密 / 模型清单，--net 再探控制面",
      "  status                查看当前账号与积分（需要网络）",
      "  models                列出可调用模型",
      "  checkin               领取每日签到积分",
      "  login --desktop       导入本机桌面端登录态",
      "  login --cookie \"...\" 用浏览器 Cookie 登录（需含 bce-sessionid）",
      "  config                打印脱敏配置",
      "",
      "通用选项: --host --port --key --data-dir",
    ].join("\n"))
    return 0
  }

  if (command === "config") {
    console.log(JSON.stringify(describeConfig(cfg), null, 2))
    return 0
  }

  if (command === "doctor") {
    const result = await runDoctor({ cfg, consoleApi, net: flags.net === true })
    console.log(formatDoctor(result))
    console.log("")
    console.log(result.ok ? "自检通过" : "自检有失败项")
    return result.ok ? 0 : 1
  }

  if (command === "models") {
    const state = loadCatalog({ snapshotPath: join(cfg.dataDir, "catalog.snapshot.json") })
    const models = Object.values(state.catalog.models)
    console.log("来源: " + state.source + (state.configPath ? "  " + state.configPath : ""))
    console.log(table(
      models.map((m) => [m.id, (m.limit.context / 1000).toFixed(0) + "k", (m.limit.output / 1000).toFixed(0) + "k", m.reasoning ? "推理" : "", m.attachment ? "图片" : ""]),
      ["model id", "上下文", "输出", "能力", "模态"],
    ))
    return 0
  }

  if (command === "login") {
    let cookies
    let source
    let accountId = ""
    let name = ""
    if (flags.desktop) {
      const login = readDesktopLogin()
      cookies = login.cookies
      source = "desktop"
      accountId = login.accountId
      name = login.name
    } else if (typeof flags.cookie === "string" && flags.cookie.trim()) {
      cookies = parseCookieString(flags.cookie)
      source = "browser"
      if (!cookies.some((c) => c.name === "bce-sessionid")) {
        console.error("Cookie 里没有 bce-sessionid，粘贴的应该是对 console.bce.baidu.com 请求头的整行值")
        return 1
      }
    } else {
      console.error("需要 --desktop 或 --cookie \"<整行 Cookie>\"")
      return 1
    }

    const header = cookieHeaderOf(cookies)
    const info = await fetchUserInfo(consoleApi, header)
    const account = toAccount({ cookies, accountId: info.accountId || accountId, name: info.name || name, source })
    const view = store.add(account)
    store.activate(account.id)
    console.log("已登录: " + (view.name || view.accountId || view.id) + "  (" + view.source + ", " + view.cookieCount + " 条 Cookie)")
    return 0
  }

  if (command === "status") {
    const account = store.pick()
    if (!account) {
      console.error("还没有账号：先运行 doctor，或 dumate-proxy login --desktop")
      return 1
    }
    const header = cookieHeaderOf(account.cookies)
    const info = await fetchUserInfo(consoleApi, header)
    const quota = await fetchQuota(consoleApi, header)
    console.log("账号:   " + (info.name || account.name || "?") + "  (" + (info.accountId || account.accountId || "?") + ")")
    console.log("来源:   " + account.source)
    console.log("积分:   " + quota.remaining.toFixed(2) + " / " + quota.total.toFixed(2) + "（已用 " + quota.used.toFixed(2) + "）")
    if (quota.soonest) console.log("到期:   " + quota.soonest.expireAt.slice(0, 10) + "  " + quota.soonest.points + " 积分")
    if (quota.bonus) console.log("签到:   累计 " + quota.bonus.days + " 天" + (quota.bonus.hasIssuedToday ? "（今天已签）" : "（今天未签）"))
    return 0
  }

  if (command === "checkin") {
    const account = store.pick()
    if (!account) {
      console.error("还没有账号")
      return 1
    }
    const csrf = extractCsrfToken(account.cookies, new URL(cfg.consoleBase).hostname)
    const result = await runCheckin(consoleApi, { cookieHeader: cookieHeaderOf(account.cookies), csrf, budgetMs: cfg.checkinBudgetMs })
    console.log(result.outcome + ": " + result.message)
    return result.outcome === "failed" ? 1 : 0
  }

  if (command === "serve") {
    const { startServer } = await import("../src/server.mjs")
    const app = await startServer({ cfg, logger })
    console.log("面板:  " + app.url + "/")
    console.log("接口:  " + app.url + "/v1/chat/completions")
    console.log("密钥:  " + (cfg.key ? "已设置" : "未设置（只接受本机）"))
    const shutdown = async () => {
      console.log("")
      logger.info("正在退出…")
      await app.close()
      process.exit(0)
    }
    process.on("SIGINT", shutdown)
    process.on("SIGTERM", shutdown)
    return null
  }

  console.error("未知命令: " + command + "（用 dumate-proxy help 看用法）")
  return 1
}

main().then((code) => {
  if (typeof code === "number") process.exitCode = code
}).catch((err) => {
  console.error("失败: " + (err?.message ?? err))
  process.exitCode = 1
})
