// 纯函数套件：Cookie 拼装、推理档位、模型过滤、响应翻译、日志脱敏。不联网。
import { strict as assert } from "node:assert"
import { buildCookieHeader, cookieHeaderOf, extractCsrfToken, missingRequired, normalizeCookies, parseCookieString } from "../src/auth.mjs"
import { normalizeReasoningBody } from "../src/reasoning.mjs"
import { estimateTokens, toAnthropicResponse, toOpenAIRequest } from "../src/convert.mjs"
import { importModels, resolveModel } from "../src/models.mjs"
import { createAccountStore } from "../src/store.mjs"
import { redact } from "../src/log.mjs"
import { check, done, tempDir, cleanup } from "./helpers.mjs"

const cookies = [
  { name: "BDUSS", value: "abc", domain: ".baidu.com" },
  { name: "bce-sessionid", value: "sess-1", domain: ".bce.baidu.com" },
  { name: "bce-user-info", value: "csrf-1", domain: ".bce.baidu.com" },
  { name: "quoted", value: "a:b c", domain: ".bce.baidu.com" },
  { name: "", value: "dirty", domain: ".baidu.com" },
]

await check("parseCookieString 解析多段并去引号", () => {
  const parsed = parseCookieString('a=1; b="x y"; bad; c=')
  assert.equal(parsed.length, 3)
  assert.equal(parsed[1].value, "x y")
  assert.equal(parsed[0].domain, ".baidu.com")
})

await check("buildCookieHeader 按域过滤并给特殊值加引号", () => {
  const header = buildCookieHeader(cookies, "console.bce.baidu.com")
  assert.ok(header.includes("BDUSS=abc"))
  assert.ok(header.includes("bce-sessionid=sess-1"))
  assert.ok(header.includes('quoted="a:b c"'))
  assert.ok(!header.includes("=dirty"), "空 name 不能拼成 =value")
})

await check("buildCookieHeader 不把 .baidu.com 的 cookie 发给别家", () => {
  const header = buildCookieHeader(cookies, "example.com")
  assert.equal(header, "")
})

await check("extractCsrfToken 只认域匹配的 bce-user-info", () => {
  assert.equal(extractCsrfToken(cookies, "console.bce.baidu.com"), "csrf-1")
  assert.equal(extractCsrfToken(cookies, "example.com"), "")
})

await check("missingRequired 指出缺失的关键 Cookie", () => {
  assert.deepEqual(missingRequired([{ name: "BDUSS", value: "x" }]), ["bce-sessionid"])
  assert.deepEqual(missingRequired(cookies), [])
})

await check("normalizeCookies 丢掉空 name 并保留域", () => {
  const out = normalizeCookies(cookies)
  assert.equal(out.length, 4)
  assert.ok(out.every((c) => c.name))
})

await check("cookieHeaderOf 全量拼接（含跨域）", () => {
  const header = cookieHeaderOf(cookies)
  assert.ok(header.includes("BDUSS=abc") && header.includes("bce-sessionid=sess-1"))
})

await check("reasoning: none 关闭思考并移除档位", () => {
  const out = JSON.parse(normalizeReasoningBody(JSON.stringify({ model: "deepseek-v41-flash", reasoning_effort: "none", messages: [] })))
  assert.equal(out.enable_thinking, false)
  assert.equal(out.thinking.type, "disabled")
  assert.equal(out.reasoning_effort, undefined)
})

await check("reasoning: low 归一成 high 并开启", () => {
  const out = JSON.parse(normalizeReasoningBody(JSON.stringify({ model: "deepseek-v41-flash", reasoning_effort: "low" })))
  assert.equal(out.reasoning_effort, "high")
  assert.equal(out.enable_thinking, true)
})

await check("reasoning: 其他模型原样返回", () => {
  const body = JSON.stringify({ model: "glm-5", reasoning_effort: "none" })
  assert.equal(normalizeReasoningBody(body), body)
})

await check("reasoning: 非 JSON 原样返回", () => {
  assert.equal(normalizeReasoningBody("not json"), "not json")
})

await check("estimateTokens 中文按字计", () => {
  assert.ok(estimateTokens("你好世界") >= 4)
  assert.ok(estimateTokens("hello world") <= 4)
  assert.equal(estimateTokens(""), 0)
})

const sourceCatalog = {
  provider: {
    QianfanPersonalQuota: {
      models: {
        "model-text": { id: "model-text", limit: { context: 1000000, output: 384000 }, modalities: { input: ["text", "image"] } },
        "glm-5": { id: "model-text", limit: { context: 1000000, output: 384000 }, modalities: { input: ["text"] } },
        "model-routing": { id: "model-routing", limit: { context: 1000, output: 1000 }, modalities: { input: ["text"] } },
        "qwen3-embedding-4b": { id: "qwen3-embedding-4b", limit: { context: 8192, output: 8192 }, modalities: { input: ["text"] } },
        "dumate-image0.1": { id: "dumate-image0.1", limit: { context: 100, output: 100 }, modalities: { input: ["text"] } },
        "deepseek-v41-flash": { id: "deepseek-v41-flash", limit: { context: 1000000, output: 384000 }, modalities: { input: ["text", "image"] } },
        "no-limit": { id: "no-limit", modalities: { input: ["text"] } },
      },
    },
  },
}

await check("importModels 只留下对话入口", () => {
  const { models, excluded } = importModels(sourceCatalog)
  assert.deepEqual(Object.keys(models).sort(), ["deepseek-v41-flash", "glm-5", "model-text"])
  assert.equal(models["model-text"].limit.context, 1000000)
  assert.equal(models["model-text"].attachment, true)
  assert.equal(models["deepseek-v41-flash"].reasoning, true)
  assert.ok(excluded >= 3)
})

await check("importModels 不给别名重复 id", () => {
  const { models } = importModels(sourceCatalog)
  assert.equal(models["glm-5"].id, "model-text")
  assert.ok(models["glm-5"].name.includes("API: model-text"))
})

await check("resolveModel 把别名解析成真实 API id", () => {
  const { models } = importModels(sourceCatalog)
  const catalog = { schema: 1, models }
  assert.equal(resolveModel(catalog, "glm-5").id, "model-text")
  assert.equal(resolveModel(catalog, "dumate/model-text", { modelPrefix: "dumate/" }).id, "model-text")
  assert.equal(resolveModel(catalog, "unknown-model").id, "unknown-model")
  assert.equal(resolveModel(catalog, "").id, "model-text")
})

await check("store 去重、激活、对外视图不含 cookie", () => {
  const dir = tempDir()
  const file = dir + "\\accounts.json"
  const store = createAccountStore({ file })
  const a = { id: "browser-1", source: "browser", accountId: "acct-1", name: "甲", cookies: [{ name: "bce-sessionid", value: "x", domain: ".baidu.com" }], addedAt: new Date().toISOString() }
  store.add(a)
  store.add({ ...a, name: "甲改名" })
  assert.equal(store.list().length, 1)
  assert.equal(store.list()[0].name, "甲改名")
  assert.equal(store.view(store.pick()).cookies, undefined)
  assert.equal(store.pick().cookies.length, 1)
  assert.ok(store.activate("browser-1"))
  assert.ok(!store.activate("nope"))
  cleanup(dir)
})

await check("redact 打码 Cookie 与 Bearer", () => {
  const text = redact("Cookie: BDUSS=abc123; bce-sessionid=deadbeef; Authorization: Bearer eyJhbGciOi.xxx")
  assert.ok(!text.includes("abc123"))
  assert.ok(!text.includes("deadbeef"))
  assert.ok(!text.includes("eyJhbGciOi.xxx"))
})

await check("toOpenAIRequest 把 system 单独成条", () => {
  const out = toOpenAIRequest({ system: "你是助手", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }, { model: "model-text" })
  assert.equal(out.messages[0].role, "system")
  assert.equal(out.messages[1].content, "hi")
  assert.equal(out.max_tokens, 64)
  assert.equal(out.model, "model-text")
})

await check("toAnthropicResponse 映射 stop_reason 与 usage", () => {
  const out = toAnthropicResponse({ id: "chatcmpl-1", choices: [{ message: { content: "hi" }, finish_reason: "length" }], usage: { prompt_tokens: 3, completion_tokens: 4 } }, { model: "model-text" })
  assert.equal(out.stop_reason, "max_tokens")
  assert.equal(out.content[0].text, "hi")
  assert.deepEqual(out.usage, { input_tokens: 3, output_tokens: 4 })
})

done()
