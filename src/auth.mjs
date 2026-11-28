// 登录态：解密桌面端 auth.json，或解析手动粘贴的 Cookie。
//
// 密文布局（本机 auth.json 实测，40 字节头 + ciphertext）：
//   iv(12) | authTag(16) | ciphertext    算法 aes-256-gcm，key 是 .cookie-key（32 字节）
// 明文是 Electron cookie 数组：[{name, value, domain, path, httpOnly, secure, ...}]
import { createDecipheriv, createHash } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { desktopUserDataDir } from "./paths.mjs"

export const REQUIRED_COOKIES = ["bce-sessionid"]

function stripQuotes(value) {
  return String(value ?? "").replace(/^["']+|["']+$/g, "")
}

export function domainMatches(cookieDomain, hostname) {
  const raw = String(cookieDomain ?? "").trim()
  if (!raw) return true
  const domain = raw.replace(/^\./, "").toLowerCase()
  const host = String(hostname ?? "").trim().toLowerCase()
  if (!host) return false
  return host === domain || host.endsWith("." + domain)
}

// auth.json 里存在 name 为空的脏条目，这里统一丢掉：否则会拼出 "=value" 这种头。
export function normalizeCookies(list) {
  const out = []
  for (const c of Array.isArray(list) ? list : []) {
    const name = String(c?.name ?? "").trim()
    if (!name) continue
    out.push({
      name,
      value: String(c?.value ?? ""),
      domain: String(c?.domain ?? ""),
      path: String(c?.path ?? "/"),
      httpOnly: Boolean(c?.httpOnly),
      secure: Boolean(c?.secure),
    })
  }
  return out
}

export function decryptCookiePayload(cipherText, key) {
  const raw = String(cipherText ?? "")
  if (!raw) throw new Error("auth.json 里没有 cookies 字段")
  if (!Buffer.isBuffer(key)) throw new Error(".cookie-key 读取失败")
  if (key.length !== 32) throw new Error(`.cookie-key 必须正好 32 字节（当前 ${key.length}）`)
  const buf = Buffer.from(raw, "base64")
  if (buf.length < 29) throw new Error(`cookies 密文过短（${buf.length} 字节）`)
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12))
  decipher.setAuthTag(buf.subarray(12, 28))
  const plain = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8")
  let parsed
  try {
    parsed = JSON.parse(plain)
  } catch {
    throw new Error("cookies 解密成功但不是 JSON")
  }
  if (!Array.isArray(parsed)) throw new Error("cookies 明文不是数组")
  return normalizeCookies(parsed)
}

// 优先读激活 profile 的 encryptedCookies，与顶层 cookies 一致时二者等价；
// 顶层缺失或账号级字段更新时，账号级更准。
export function readDesktopLogin({ userDataDir = desktopUserDataDir() } = {}) {
  const authPath = join(userDataDir, "auth.json")
  const keyPath = join(userDataDir, ".cookie-key")
  const st = statSync(authPath)
  if (!st.isFile() || st.size <= 0 || st.size > 1024 * 1024) throw new Error("auth.json 大小异常")
  const auth = JSON.parse(readFileSync(authPath, "utf8"))
  const key = readFileSync(keyPath)

  const profiles = Array.isArray(auth?.accountProfiles) ? auth.accountProfiles : []
  const active = profiles.find((p) => p?.profileId && p.profileId === auth?.activeProfileId) || profiles[0] || null
  const cipher = active?.encryptedCookies || auth?.cookies
  const cookies = decryptCookiePayload(cipher, key)

  return {
    cookies,
    accountId: String(active?.bceAccountId ?? active?.bceUserId ?? ""),
    userId: String(active?.bceUserId ?? ""),
    name: String(active?.displayName ?? ""),
    profileId: String(active?.profileId ?? ""),
    source: "desktop",
    authPath,
    keyPath,
  }
}

// 序列化给某个 host 用：按 domain 过滤，值里有 : | ; = 空格就加引号。
// 少这一步 POST 接口会直接回“登录凭证已过期”。
export function buildCookieHeader(cookies, hostname) {
  return normalizeCookies(cookies)
    .filter((c) => c.name && domainMatches(c.domain, hostname))
    .map((c) => {
      let value = stripQuotes(c.value)
      if (/[:|;=\s]/.test(value)) value = `"${value}"`
      return `${c.name}=${value}`
    })
    .join("; ")
}

// csrftoken 就是 bce-user-info 这条 cookie 的值（按目标域过滤）。
export function extractCsrfToken(cookies, hostname) {
  const hit = normalizeCookies(cookies).find(
    (c) => c.name === "bce-user-info" && c.domain && domainMatches(c.domain, hostname),
  )
  return hit ? stripQuotes(hit.value) : ""
}

export function parseCookieString(raw) {
  const out = []
  for (const part of String(raw ?? "").split(";")) {
    const idx = part.indexOf("=")
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    if (!name) continue
    let value = part.slice(idx + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1)
    out.push({ name, value, domain: ".baidu.com", path: "/" })
  }
  return out
}

export function cookieHeaderOf(cookies) {
  return normalizeCookies(cookies)
    .map((c) => `${c.name}=${stripQuotes(c.value)}`)
    .join("; ")
}

export function missingRequired(cookies) {
  const names = new Set(normalizeCookies(cookies).map((c) => c.name))
  return REQUIRED_COOKIES.filter((n) => !names.has(n))
}

// 账号指纹：同一份 cookie 每次算出的 id 相同，用于持久化去重（不落原文）。
export function fingerprint(cookieHeader) {
  return createHash("sha256").update(String(cookieHeader)).digest("hex").slice(0, 16)
}

export function toAccount({ cookies, accountId, name, source }) {
  const header = cookieHeaderOf(cookies)
  return {
    id: `${source}-${fingerprint(header)}`,
    source,
    accountId: accountId || "",
    name: name || "",
    cookieCount: normalizeCookies(cookies).length,
    cookies: normalizeCookies(cookies),
    addedAt: new Date().toISOString(),
  }
}
