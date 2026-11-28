// 自检：不联网也能跑完 1-6 项；--net 再加一次真实控制面探测（只读，不消耗积分）。
import { existsSync, mkdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { desktopUserDataDir, discoverConfig, readInstallInfo } from "./paths.mjs"
import { missingRequired, readDesktopLogin, REQUIRED_COOKIES } from "./auth.mjs"
import { loadCatalog } from "./models.mjs"
import { fetchQuota, fetchUserInfo } from "./usage.mjs"

const MIN_NODE = 20

function versionParts(v) {
  return String(v).replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0)
}

export async function runDoctor({ cfg, consoleApi, net = false } = {}) {
  const checks = []
  const add = (level, label, detail) => checks.push({ level, label, detail })

  const major = versionParts(process.version)[0]
  add(major >= MIN_NODE ? "ok" : "fail", "Node 版本", process.version + "（需要 >= " + MIN_NODE + "）")

  try {
    mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 })
    add("ok", "数据目录", cfg.dataDir)
  } catch (err) {
    add("fail", "数据目录", cfg.dataDir + " 不可写: " + (err?.message ?? err))
  }

  const userDataDir = desktopUserDataDir()
  const hasDir = userDataDir && existsSync(userDataDir)
  add(hasDir ? "ok" : "fail", "DuMate 数据目录", userDataDir || "(APPDATA 为空，路径推导失败)")

  let desktop = null
  if (hasDir) {
    try {
      const st = statSync(join(userDataDir, "auth.json"))
      desktop = readDesktopLogin({ userDataDir })
      const missing = missingRequired(desktop.cookies)
      add("ok", "桌面端登录态", "auth.json " + st.size + " 字节，解密出 " + desktop.cookies.length + " 条 Cookie，账号 " + (desktop.name || desktop.accountId || "?"))
      add(missing.length ? "warn" : "ok", "关键 Cookie", missing.length ? "缺少 " + missing.join(", ") : "包含 " + REQUIRED_COOKIES.join(", "))
    } catch (err) {
      add("warn", "桌面端登录态", "读不到或解密失败: " + (err?.message ?? err) + "（仍可用浏览器 Cookie 登录）")
    }
  }

  const install = hasDir ? readInstallInfo(userDataDir) : null
  add(install ? "ok" : "warn", "客户端安装", install ? install.dir + (install.version ? "  v" + install.version : "") : "没有读到 install 信息（不影响代理）")

  const catalog = loadCatalog({ snapshotPath: join(cfg.dataDir, "catalog.snapshot.json") })
  const count = Object.keys(catalog.catalog.models).length
  add(count > 0 ? "ok" : "warn", "模型清单", count + " 条（来源 " + catalog.source + "）")
  add(catalog.configPath ? "ok" : "warn", "opencode.json", catalog.configPath || "未定位（用快照/内置参考清单）")

  const names = Object.keys(catalog.catalog.models)
  const featured = ["model-text", "deepseek-v41-flash", "glm-5"].filter((n) => names.includes(n))
  if (featured.length) add("ok", "常用入口", featured.join(", "))

  if (net && desktop) {
    const header = desktop.cookies.map((c) => c.name + "=" + c.value).join("; ")
    try {
      const info = await fetchUserInfo(consoleApi, header)
      add("ok", "控制面连通", "user/info 正常，账号 " + (info.name || info.accountId || "?"))
      const quota = await fetchQuota(consoleApi, header)
      add("ok", "积分", "剩余 " + quota.remaining.toFixed(2) + " / 总计 " + quota.total.toFixed(2))
    } catch (err) {
      add("fail", "控制面连通", err?.message ?? String(err))
    }
  } else if (net) {
    add("warn", "控制面连通", "没有桌面端登录态，跳过联网探测")
  }

  return {
    ok: !checks.some((c) => c.level === "fail"),
    checks,
    catalog,
    desktop,
  }
}

export function formatDoctor(result) {
  const marks = { ok: "✓", warn: "!", fail: "✗" }
  return result.checks.map((c) => marks[c.level] + " " + c.label.padEnd(14, " ") + " " + c.detail).join("\n")
}
