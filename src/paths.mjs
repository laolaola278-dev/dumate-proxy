// 跨平台定位 DuMate 桌面端数据目录与账号级 opencode.json。
//
// 这台机器（Windows）实测：
//   %APPDATA%\\qianfan-desktop-app\\auth.json        登录态（cookies 为 AES-256-GCM 密文）
//   %APPDATA%\\qianfan-desktop-app\\.cookie-key      32 字节密钥
//   %APPDATA%\\qianfan-desktop-app\\qianfan_desk_xdg\\<bceAccountId>\\config\\opencode\\opencode.json
//   %APPDATA%\\qianfan-desktop-app\\dumate-install.json   安装信息（install_dir，snake_case）
//
// macOS / Linux 的默认路径按各平台约定推导；DUMATE_USER_DATA_DIR 在三个平台都优先。

import { readFileSync, readdirSync, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { homedir } from "node:os"

export const DUMATE_APP_DIR = "qianfan-desktop-app"

export function desktopUserDataDir({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const override = String(env.DUMATE_USER_DATA_DIR ?? "").trim()
  if (override) return override
  if (platform === "darwin") return join(home, "Library", "Application Support", DUMATE_APP_DIR)
  if (platform === "linux") return join(env.XDG_CONFIG_HOME || join(home, ".config"), DUMATE_APP_DIR)
  // Windows：APPDATA 缺失时返回相对路径，由调用方降级为“无桌面登录态”，
  // 不去猜一个可能属于别人的 home 目录。
  return join(env.APPDATA || "", DUMATE_APP_DIR)
}

const SAFE_ACCOUNT = /^[a-zA-Z0-9_-]{1,160}$/
// DuMate 在账号目录旁边还会建 global / data 这类非账号目录。
const NON_ACCOUNT_DIRS = new Set(["global", "data"])

function readJson(path, maxBytes = 2 * 1024 * 1024) {
  const st = statSync(path)
  if (!st.isFile() || st.size <= 0 || st.size > maxBytes) throw new Error(`文件不可用或过大: ${path}`)
  return JSON.parse(readFileSync(path, "utf8"))
}

export function readAuthFile(userDataDir = desktopUserDataDir()) {
  return readJson(join(userDataDir, "auth.json"), 1024 * 1024)
}

// 激活账号：activeProfileId 命中的那个；没有就只在唯一账号目录下自动选，多账号不猜。
export function activeAccountId(userDataDir = desktopUserDataDir()) {
  try {
    const auth = readAuthFile(userDataDir)
    const profiles = Array.isArray(auth?.accountProfiles) ? auth.accountProfiles : []
    const active = profiles.find((p) => p?.profileId && p.profileId === auth?.activeProfileId)
    const id = active?.bceAccountId
    if (id !== undefined && id !== null && id !== "") return String(id)
  } catch {
    // 没有可读的 auth.json，走后面的唯一账号推断
  }
  const root = join(userDataDir, "qianfan_desk_xdg")
  try {
    const dirs = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !NON_ACCOUNT_DIRS.has(d.name) && SAFE_ACCOUNT.test(d.name))
    if (dirs.length === 1) return dirs[0].name
  } catch {
    // 根本没有账号目录
  }
  return undefined
}

export function discoverConfig({ userDataDir = desktopUserDataDir(), env = process.env } = {}) {
  const override = String(env.DUMATE_OPENCODE_CONFIG ?? "").trim()
  if (override) return isAbsolute(override) ? override : undefined
  const id = activeAccountId(userDataDir)
  if (id === undefined) return undefined
  if (!SAFE_ACCOUNT.test(id)) return undefined
  return join(userDataDir, "qianfan_desk_xdg", id, "config", "opencode", "opencode.json")
}

// 安装信息：新版写 dumate-install.json（snake_case install_dir），老版写 install.json（installDir）。
export function readInstallInfo(userDataDir = desktopUserDataDir()) {
  const candidates = ["dumate-install.json", "install.json"]
  for (const name of candidates) {
    try {
      const info = readJson(join(userDataDir, name), 64 * 1024)
      const dir = String(info?.install_dir ?? info?.installDir ?? "").trim()
      if (dir) return { dir, version: String(info?.version ?? ""), file: name }
    } catch {
      // 换下一个候选
    }
  }
  return null
}
