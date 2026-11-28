// 安全套件：密钥、回环限制、日志脱敏、上游目标不可被客户端改写。
import { strict as assert } from "node:assert"
import { startMockUpstream } from "./mock-upstream.mjs"
import { createApp, startServer } from "../src/server.mjs"
import { loadConfig } from "../src/config.mjs"
import { createLogger } from "../src/log.mjs"
import { createAccountStore, defaultStoreFile } from "../src/store.mjs"
import { toAccount } from "../src/auth.mjs"
import { check, done, tempDir, cleanup } from "./helpers.mjs"

const mock = await startMockUpstream()
const dir = tempDir()
const baseOverrides = {
  host: "127.0.0.1",
  port: 0,
  dataDir: dir,
  consoleBase: mock.consoleBase,
  gatewayBase: mock.gatewayBase,
  consoleHost: "console.bce.baidu.com",
  allowInsecureBase: true,
  quiet: true,
}

const COOKIE_SECRET = "SESSION-SECRET-777"
const cfg = loadConfig({ overrides: { ...baseOverrides, key: "k-secret" } })
const logger = createLogger({ quiet: true, size: 400 })
const store = createAccountStore({ file: defaultStoreFile(dir) })
store.add(toAccount({
  cookies: [
    { name: "BDUSS", value: "BDUSS-SECRET-888", domain: ".baidu.com" },
    { name: "bce-sessionid", value: COOKIE_SECRET, domain: ".baidu.com" },
    { name: "bce-user-info", value: "csrf-1", domain: ".baidu.com" },
  ],
  accountId: "acct-sec",
  name: "安全测试",
  source: "browser",
}))

const app = await startServer({ cfg, logger, store })
const base = app.url

await check("无密钥配置下，非回环请求被拒", async () => {
  const cfgNoKey = loadConfig({ overrides: { ...baseOverrides, key: "" } })
  const appNoKey = createApp({ cfg: cfgNoKey, logger })
  const fakeReq = { socket: { remoteAddress: "10.1.2.3" }, headers: {} }
  assert.throws(() => appNoKey.authorize(fakeReq), /回环/)
  const loopReq = { socket: { remoteAddress: "127.0.0.1" }, headers: {} }
  appNoKey.authorize(loopReq)
})

await check("密钥比较支持正确/错误/为空", () => {
  assert.equal(app.keyEquals("k-secret"), true)
  assert.equal(app.keyEquals("k-secret2"), false)
  assert.equal(app.keyEquals(""), false)
})

await check("客户端改不了上游目标", async () => {
  const res = await fetch(base + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer k-secret", "content-type": "application/json" },
    body: JSON.stringify({
      model: "https://evil.example/v1/chat/completions",
      messages: [{ role: "user", content: "hi" }],
    }),
  })
  assert.equal(res.status, 200)
  const paths = mock.state.requests.filter((r) => r.method === "POST").map((r) => r.path)
  assert.ok(paths.every((p) => p === "/gateway/apis/v1/chat/completions"), "只允许打官方 chat 端点")
})

await check("日志里没有 cookie 值、没有 Bearer token", async () => {
  const dump = JSON.stringify(logger.recent(400))
  assert.ok(!dump.includes(COOKIE_SECRET), "cookie 值泄漏到日志")
  assert.ok(!dump.includes("BDUSS-SECRET-888"), "BDUSS 泄漏到日志")
  assert.ok(!dump.includes("Bearer "), "Bearer 头泄漏到日志")
  assert.ok(dump.includes("chat"), "请求日志应该存在")
})

await check("流式请求也会记一条 request 日志", async () => {
  await fetch(base + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer k-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "model-text", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  const requests = logger.recent(400).filter((l) => l.meta?.kind === "request")
  assert.ok(requests.some((l) => l.meta.stream === true))
})

await check("账号视图不带 cookies", () => {
  const view = store.view(store.pick())
  assert.equal(view.cookies, undefined)
  assert.equal(view.cookieCount, 3)
})

await app.close()
await mock.close()
cleanup(dir)
done()
