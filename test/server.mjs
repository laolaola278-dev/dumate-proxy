// 端到端套件：真起 HTTP 服务，上游是本机 mock。覆盖 OpenAI / Anthropic / 管理接口 / token 自愈。
import { strict as assert } from "node:assert"
import { join } from "node:path"
import { startMockUpstream } from "./mock-upstream.mjs"
import { startServer } from "../src/server.mjs"
import { loadConfig } from "../src/config.mjs"
import { createLogger } from "../src/log.mjs"
import { createAccountStore, defaultStoreFile } from "../src/store.mjs"
import { toAccount } from "../src/auth.mjs"
import { check, done, tempDir, cleanup } from "./helpers.mjs"

const mock = await startMockUpstream()
const dir = tempDir()
const cfg = loadConfig({
  overrides: {
    host: "127.0.0.1",
    port: 0,
    key: "k-test",
    dataDir: dir,
    consoleBase: mock.consoleBase,
    gatewayBase: mock.gatewayBase,
    consoleHost: "console.bce.baidu.com",
    allowInsecureBase: true,
    quiet: true,
    logSize: 300,
  },
})
const logger = createLogger({ quiet: true, size: 300 })
const store = createAccountStore({ file: defaultStoreFile(dir) })
store.add(toAccount({
  cookies: [
    { name: "BDUSS", value: "bd", domain: ".baidu.com" },
    { name: "bce-sessionid", value: "sess-1", domain: ".baidu.com" },
    { name: "bce-user-info", value: "csrf-1", domain: ".baidu.com" },
  ],
  accountId: "acct-1",
  name: "测试账号",
  source: "browser",
}))

const app = await startServer({ cfg, logger, store })
const base = app.url

async function call(path, { method = "GET", body, key = "k-test", headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(key ? { authorization: "Bearer " + key } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, headers: res.headers, text, json }
}

await check("/health 不需要密钥", async () => {
  const r = await call("/health", { key: "" })
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.ok(r.json.models > 0)
})

await check("/v1/models 缺密钥返回 401", async () => {
  const r = await call("/v1/models", { key: "" })
  assert.equal(r.status, 401)
  assert.ok(r.json.error.message.includes("密钥"))
})

await check("/v1/models 带密钥返回目录", async () => {
  const r = await call("/v1/models")
  assert.equal(r.status, 200)
  assert.equal(r.json.object, "list")
  assert.ok(r.json.data.some((m) => m.id === "model-text"))
})

await check("chat 非流式透传内容与 usage", async () => {
  const r = await call("/v1/chat/completions", { method: "POST", body: { model: "model-text", messages: [{ role: "user", content: "你好" }] } })
  assert.equal(r.status, 200)
  assert.ok(r.json.choices[0].message.content.includes("DuMate"))
  assert.equal(r.json.usage.total_tokens, 21)
  assert.equal(r.json.model, "model-text")
})

await check("chat 把 reasoning_effort 改写成上游开关", async () => {
  const r = await call("/v1/chat/completions", {
    method: "POST",
    body: { model: "deepseek-v41-flash", reasoning_effort: "low", messages: [{ role: "user", content: "hi" }] },
  })
  assert.equal(r.status, 200)
  const last = [...mock.state.requests].reverse().find((x) => x.path.endsWith("/chat/completions"))
  const sent = JSON.parse(last.body)
  assert.equal(sent.model, "deepseek-v41-flash")
  assert.equal(sent.reasoning_effort, "high")
  assert.equal(sent.enable_thinking, true)
  assert.equal(sent.thinking.type, "enabled")
})

await check("chat 流式返回 SSE 并以 [DONE] 结束", async () => {
  const r = await call("/v1/chat/completions", {
    method: "POST",
    body: { model: "model-text", stream: true, messages: [{ role: "user", content: "你好" }] },
  })
  assert.equal(r.status, 200)
  assert.ok(String(r.headers.get("content-type")).includes("text/event-stream"))
  assert.ok(r.text.includes("你好"))
  assert.ok(r.text.trimEnd().endsWith("[DONE]"))
})

await check("gateway token 失效时自动重取并重试一次", async () => {
  const before = mock.state.issued
  mock.state.validTokens.clear()
  const r = await call("/v1/chat/completions", { method: "POST", body: { model: "model-text", messages: [{ role: "user", content: "retry" }] } })
  assert.equal(r.status, 200, r.text.slice(0, 200))
  assert.ok(mock.state.issued > before, "应该重新换过 token")
})

await check("上游一直 401 时返回 authentication_error", async () => {
  mock.state.revokeAll = true
  const r = await call("/v1/chat/completions", { method: "POST", body: { model: "model-text", messages: [{ role: "user", content: "x" }] } })
  mock.state.revokeAll = false
  assert.equal(r.status, 401)
  assert.equal(r.json.error.type, "authentication_error")
})

await check("anthropic 非流式返回 message 形状", async () => {
  const r = await call("/v1/messages", { method: "POST", body: { model: "model-text", max_tokens: 64, messages: [{ role: "user", content: "你好" }] } })
  assert.equal(r.status, 200)
  assert.equal(r.json.type, "message")
  assert.ok(r.json.content[0].text.includes("DuMate"))
  assert.equal(r.json.usage.input_tokens, 12)
  assert.equal(r.json.stop_reason, "end_turn")
})

await check("anthropic 流式翻译成 message_start/delta/message_stop", async () => {
  const r = await call("/v1/messages", { method: "POST", body: { model: "model-text", max_tokens: 64, stream: true, messages: [{ role: "user", content: "你好" }] } })
  assert.equal(r.status, 200)
  assert.ok(r.text.includes("event: message_start"))
  assert.ok(r.text.includes("content_block_delta"))
  assert.ok(r.text.includes("event: message_stop"))
})

await check("管理接口：用 Cookie 登录", async () => {
  const r = await call("/admin/api/login", { method: "POST", body: { cookie: "BDUSS=x; bce-sessionid=sess-2; bce-user-info=csrf-1" } })
  assert.equal(r.status, 200)
  assert.equal(r.json.account.accountId, "acct-1")
  assert.equal(r.json.account.cookies, undefined)
})

await check("管理接口：积分归一化", async () => {
  const r = await call("/admin/api/quota")
  assert.equal(r.status, 200)
  assert.equal(r.json.quota.total, 1000)
  assert.equal(r.json.quota.remaining, 750)
  assert.ok(r.json.quota.soonest.expireAt.startsWith("2030-"))
})

await check("管理接口：签到第一次 claimed，第二次 done", async () => {
  const first = await call("/admin/api/checkin", { method: "POST" })
  assert.equal(first.json.outcome, "claimed")
  assert.equal(first.json.credit, 500)
  const second = await call("/admin/api/checkin", { method: "POST" })
  assert.equal(second.json.outcome, "done")
})

await check("管理接口：坏 Cookie 登录返回 401", async () => {
  const r = await call("/admin/api/login", { method: "POST", body: { cookie: "BDUSS=x" } })
  assert.equal(r.status, 400)
  const r2 = await call("/admin/api/login", { method: "POST", body: { cookie: "BDUSS=x; bce-sessionid=bad" } })
  assert.equal(r2.status, 401)
})

await check("未知路径 404", async () => {
  const r = await call("/nope")
  assert.equal(r.status, 404)
})

await app.close()
await mock.close()
cleanup(dir)
done()
