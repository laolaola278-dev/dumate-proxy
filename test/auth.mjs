// auth.json 解密套件：本机真实布局 iv(12) + tag(16) + ct，aes-256-gcm。
import { strict as assert } from "node:assert"
import { createCipheriv, randomBytes } from "node:crypto"
import { writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { decryptCookiePayload, readDesktopLogin } from "../src/auth.mjs"
import { check, done, tempDir, cleanup } from "./helpers.mjs"

function seal(cookies, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(cookies), "utf8"), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64")
}

const plain = [
  { name: "BDUSS", value: "bd-value", domain: ".baidu.com", path: "/" },
  { name: "bce-sessionid", value: "sess-value", domain: ".bce.baidu.com", path: "/" },
  { name: "", value: "dirty", domain: ".baidu.com" },
]

await check("decryptCookiePayload 还原 cookie 数组并丢掉空 name", () => {
  const key = randomBytes(32)
  const out = decryptCookiePayload(seal(plain, key), key)
  assert.equal(out.length, 2)
  assert.equal(out[1].name, "bce-sessionid")
})

await check("decryptCookiePayload 拒绝错误长度的 key", () => {
  assert.throws(() => decryptCookiePayload(seal(plain, randomBytes(32)), Buffer.alloc(16)), /32 字节/)
})

await check("decryptCookiePayload 拒绝被篡改的密文", () => {
  const key = randomBytes(32)
  const blob = Buffer.from(seal(plain, key), "base64")
  blob[blob.length - 1] ^= 0xff
  assert.throws(() => decryptCookiePayload(blob.toString("base64"), key))
})

await check("readDesktopLogin 走激活 profile 的 encryptedCookies", () => {
  const dir = tempDir()
  const key = randomBytes(32)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, ".cookie-key"), key)
  const topLevel = seal([{ name: "top", value: "1", domain: ".baidu.com" }], key)
  const perProfile = seal(plain, key)
  writeFileSync(join(dir, "auth.json"), JSON.stringify({
    cookies: topLevel,
    activeProfileId: "p-1",
    accountProfiles: [
      { profileId: "p-0", bceAccountId: "acct-0", displayName: "旧账号", encryptedCookies: topLevel },
      { profileId: "p-1", bceAccountId: "acct-1", displayName: "新账号", encryptedCookies: perProfile },
    ],
  }))
  const login = readDesktopLogin({ userDataDir: dir })
  assert.equal(login.accountId, "acct-1")
  assert.equal(login.name, "新账号")
  assert.ok(login.cookies.some((c) => c.name === "bce-sessionid"))
  cleanup(dir)
})

await check("readDesktopLogin 没有 auth.json 时报错而不是静默返回空", () => {
  const dir = tempDir()
  assert.throws(() => readDesktopLogin({ userDataDir: dir }))
  cleanup(dir)
})

done()
