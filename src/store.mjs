// 账号存储：多账号 Cookie 落盘，0600，原子替换。
// 只在本地保存 cookie 数组；对外一律返回 view（不含 cookies）。
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"

const EMPTY = () => ({ version: 1, activeId: null, accounts: [] })

export function createAccountStore({ file, logger } = {}) {
  const state = EMPTY()

  function load() {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      if (parsed && Array.isArray(parsed.accounts)) {
        state.version = 1
        state.activeId = parsed.activeId ?? null
        state.accounts = parsed.accounts.filter((a) => a && typeof a.id === "string" && Array.isArray(a.cookies))
      }
    } catch {
      // 首次启动或文件损坏：从空开始
    }
    if (state.activeId && !state.accounts.some((a) => a.id === state.activeId)) state.activeId = null
    return state
  }

  function save() {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temp = file + "." + randomUUID() + ".tmp"
    try {
      writeFileSync(temp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600, flag: "wx" })
      renameSync(temp, file)
      try {
        chmodSync(file, 0o600)
      } catch {
        // Windows 上 chmod 只是尽力
      }
    } finally {
      try {
        unlinkSync(temp)
      } catch {
        // 已重命名
      }
    }
  }

  function view(account) {
    if (!account) return null
    return {
      id: account.id,
      source: account.source,
      accountId: account.accountId,
      name: account.name,
      cookieCount: account.cookieCount ?? account.cookies?.length ?? 0,
      addedAt: account.addedAt,
    }
  }

  function add(account) {
    const idx = state.accounts.findIndex((a) => a.id === account.id)
    if (idx >= 0) state.accounts[idx] = { ...account, addedAt: state.accounts[idx].addedAt ?? account.addedAt }
    else state.accounts.push(account)
    if (!state.activeId) state.activeId = account.id
    save()
    logger?.info("账号已保存: " + (account.name || account.accountId || account.id) + " (" + account.source + ")")
    return view(state.accounts.find((a) => a.id === account.id))
  }

  function remove(id) {
    const before = state.accounts.length
    state.accounts = state.accounts.filter((a) => a.id !== id)
    if (state.activeId === id) state.activeId = state.accounts[0]?.id ?? null
    save()
    return before !== state.accounts.length
  }

  function activate(id) {
    if (!state.accounts.some((a) => a.id === id)) return false
    state.activeId = id
    save()
    return true
  }

  function get(id) {
    if (!id) return null
    return state.accounts.find((a) => a.id === id) ?? null
  }

  function pick(selector) {
    if (selector) {
      const byId = get(selector)
      if (byId) return byId
      const byAccountId = state.accounts.find((a) => a.accountId === selector)
      if (byAccountId) return byAccountId
      return null
    }
    return get(state.activeId) ?? state.accounts[0] ?? null
  }

  function list() {
    return state.accounts.map(view)
  }

  load()
  return { state, add, remove, activate, get, pick, list, view, save, file: () => file }
}

export function defaultStoreFile(dataDir) {
  return join(dataDir, "accounts.json")
}
