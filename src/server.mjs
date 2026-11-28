// HTTP 服务：OpenAI / Anthropic 兼容端点 + 管理 API + 单页面板。
//
// 关键约束：
//   - 上游地址由配置拼出来，客户端无法改目标；redirect 一律 manual。
//   - 客户端密钥没设时只接受回环请求（绑定非回环又没 key 在 config 里就被拒）。
//   - 日志与面板只拿脱敏视图，cookie 原文不出进程。
import { createServer } from "node:http"
import { createHash, timingSafeEqual } from "node:crypto"
import { join } from "node:path"
import { createConsole, signInError } from "./console.mjs"
import { createTokenStore } from "./token.mjs"
import { createUpstream } from "./upstream.mjs"
import { createAccountStore, defaultStoreFile } from "./store.mjs"
import {
  cookieHeaderOf,
  extractCsrfToken,
  missingRequired,
  parseCookieString,
  readDesktopLogin,
  toAccount,
} from "./auth.mjs"
import { loadCatalog, openAIList, resolveModel } from "./models.mjs"
import { fetchQuota, fetchUserInfo, runCheckin } from "./usage.mjs"
import { normalizeReasoningBody } from "./reasoning.mjs"
import {
  AnthropicStream,
  estimateTokens,
  estimateUsageFromBody,
  toAnthropicResponse,
  toOpenAIRequest,
} from "./convert.mjs"
import { dashboardHtml } from "./dashboard.mjs"
import { VERSION, describeConfig } from "./config.mjs"

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, x-api-key, x-dumate-account, anthropic-version, anthropic-beta",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
}

function httpError(status, message, type) {
  const err = new Error(message)
  err.status = status
  err.type = type ?? (status === 401 ? "authentication_error" : "invalid_request_error")
  return err
}

function sendJson(res, status, payload, extra = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...CORS,
    ...extra,
  })
  res.end(body)
}

function sendError(res, status, message, type = "invalid_request_error") {
  if (res.headersSent) {
    try { res.end() } catch {}
    return
  }
  sendJson(res, status, { error: { message, type, code: status } })
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0)
    if (declared && declared > limit) return reject(httpError(413, "请求体过大（上限 " + limit + " 字节）"))
    let size = 0
    const chunks = []
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(httpError(413, "请求体过大（上限 " + limit + " 字节）"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function parseJsonBody(raw, what = "请求体") {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object")
    return parsed
  } catch {
    throw httpError(400, what + "不是合法 JSON 对象")
  }
}

function completionText(json) {
  const content = json?.choices?.[0]?.message?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map((p) => p?.text ?? "").join("")
  return ""
}

function withEstimatedUsage(json, promptEstimate) {
  if (json?.usage && Number.isFinite(json.usage.prompt_tokens)) return json
  const completion = estimateTokens(completionText(json))
  const prompt = promptEstimate || 0
  json.usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, estimated: true }
  return json
}

export function createApp({ cfg, logger, store, consoleApi, tokenStore, upstream, catalogInfo, startedAt = Date.now() } = {}) {
  const snapshotPath = join(cfg.dataDir, "catalog.snapshot.json")
  let catalogState = catalogInfo ?? loadCatalog({ snapshotPath })
  const consoleHost = cfg.consoleHost || new URL(cfg.consoleBase).hostname

  const accountStore = store ?? createAccountStore({ file: defaultStoreFile(cfg.dataDir), logger })
  const api = consoleApi ?? createConsole({ base: cfg.consoleBase, ua: cfg.ua, timeoutMs: cfg.consoleTimeoutMs })
  const tokens = tokenStore ?? createTokenStore({ consoleApi: api, ttlMs: cfg.tokenTtlMs })
  const chat = upstream ?? createUpstream({
    gatewayBase: cfg.gatewayBase,
    ua: cfg.ua,
    tokenStore: tokens,
    timeoutMs: cfg.requestTimeoutMs,
    retryOnAuth: cfg.retryOnAuth,
  })

  const catalog = () => catalogState.catalog
  const reloadCatalog = () => {
    catalogState = loadCatalog({ snapshotPath })
    logger.info("模型清单已刷新: " + Object.keys(catalogState.catalog.models).length + " 条，来源 " + catalogState.source)
    return catalogState
  }

  const keyHash = cfg.key ? createHash("sha256").update(cfg.key).digest() : null

  function keyEquals(candidate) {
    if (!keyHash) return true
    const given = String(candidate ?? "")
    if (!given) return false
    const digest = createHash("sha256").update(given).digest()
    return timingSafeEqual(digest, keyHash)
  }

  function isLoopback(req) {
    const addr = String(req.socket?.remoteAddress ?? "")
    return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1"
  }

  function clientKey(req) {
    const header = String(req.headers.authorization ?? "")
    const bearer = /^bearer\s+(.+)$/i.exec(header)
    if (bearer) return bearer[1].trim()
    return String(req.headers["x-api-key"] ?? "").trim()
  }

  function authorize(req) {
    if (!cfg.key) {
      if (!isLoopback(req)) throw httpError(403, "没有设置访问密钥，只接受本机回环请求")
      return
    }
    if (!keyEquals(clientKey(req))) throw httpError(401, "访问密钥无效（Authorization: Bearer <KEY> 或 x-api-key）")
  }

  function pickAccount(req) {
    const selector = String(req.headers["x-dumate-account"] ?? "").trim()
    const account = accountStore.pick(selector || undefined)
    if (!account) {
      throw httpError(401, "还没有登录 DuMate 账号：打开面板粘贴 Cookie，或运行 dumate-proxy login --desktop")
    }
    return account
  }

  function credentialsOf(account) {
    return {
      header: cookieHeaderOf(account.cookies),
      csrf: extractCsrfToken(account.cookies, consoleHost),
    }
  }

  function requestLog({ model, stream, status, started, tokens: used, account }) {
    const ms = Date.now() - started
    logger.record("info", "chat " + model + " -> " + status + " " + ms + "ms", {
      kind: "request",
      model,
      stream,
      status,
      ms,
      tokens: used || 0,
      account: accountStore.view(account)?.name || accountStore.view(account)?.accountId || "",
    })
  }

  function upstreamFailure(res, err, model, started, account) {
    const expired = err?.signIn === "expired"
    const status = expired ? 401 : err?.name === "TimeoutError" ? 504 : 502
    requestLog({ model, stream: false, status, started, account })
    logger.warn("上游失败: " + (err?.message ?? err))
    return sendError(res, status, err?.message ?? "上游请求失败", expired ? "authentication_error" : "api_error")
  }

  async function upstreamErrorResponse(res, upstreamRes, model, started, account) {
    const raw = await upstreamRes.text().catch(() => "")
    let message = "DuMate 上游 HTTP " + upstreamRes.status
    try {
      const parsed = JSON.parse(raw)
      message = parsed?.error?.message ?? parsed?.message ?? message
    } catch {
      if (raw && raw.length < 400) message = message + ": " + raw.replace(/\s+/g, " ").slice(0, 200)
    }
    const status = upstreamRes.status === 401 || upstreamRes.status === 403 ? 401 : upstreamRes.status >= 500 ? 502 : 400
    requestLog({ model, stream: false, status, started, account })
    return sendError(res, status, message, status === 401 ? "authentication_error" : "api_error")
  }

  // ---------------- chat ----------------

  async function handleChat(req, res) {
    const account = pickAccount(req)
    const body = parseJsonBody(await readBody(req, cfg.maxBodyBytes))
    if (!Array.isArray(body.messages) || !body.messages.length) throw httpError(400, "messages 必须是非空数组")

    const resolved = resolveModel(catalog().models, body.model, cfg)
    body.model = resolved.id
    const stream = body.stream === true
    const promptEstimate = estimateUsageFromBody(body)
    const bodyText = normalizeReasoningBody(JSON.stringify(body))
    const { header } = credentialsOf(account)
    const started = Date.now()

    let upstreamRes
    try {
      upstreamRes = await chat.open({ cookieHeader: header, bodyText, stream })
    } catch (err) {
      return upstreamFailure(res, err, resolved.id, started, account)
    }
    if (!upstreamRes.ok) return upstreamErrorResponse(res, upstreamRes, resolved.id, started, account)

    if (!stream) {
      const raw = await upstreamRes.text()
      let json = null
      try { json = JSON.parse(raw) } catch {}
      if (!json) {
        requestLog({ model: resolved.id, stream: false, status: 502, started, account })
        return sendError(res, 502, "上游返回非 JSON：" + raw.slice(0, 200), "api_error")
      }
      withEstimatedUsage(json, promptEstimate)
      requestLog({ model: resolved.id, stream: false, status: 200, started, tokens: json.usage?.total_tokens, account })
      return sendJson(res, 200, json)
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      ...CORS,
    })

    const reader = upstreamRes.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let usage = null
    let completionChars = 0
    let aborted = false
    req.on("close", () => {
      if (!res.writableEnded) {
        aborted = true
        reader.cancel().catch(() => {})
      }
    })

    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        res.write(Buffer.from(value))
        buffer += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).replace(/\r$/, "").trim()
          buffer = buffer.slice(nl + 1)
          if (!line.startsWith("data:")) continue
          const payload = line.slice(5).trim()
          if (!payload || payload === "[DONE]") continue
          try {
            const chunk = JSON.parse(payload)
            if (chunk?.usage) usage = chunk.usage
            const delta = chunk?.choices?.[0]?.delta?.content
            if (typeof delta === "string") completionChars += delta.length
          } catch {}
        }
      }
    } catch (err) {
      if (!aborted) logger.warn("流式转发中断: " + (err?.message ?? err))
      if (!res.writableEnded) sendError(res, 502, "流式转发中断", "api_error")
    } finally {
      if (!res.writableEnded) res.end()
    }

    const tokens = usage?.total_tokens ?? (promptEstimate + Math.ceil(completionChars / 2))
    requestLog({ model: resolved.id, stream: true, status: aborted ? 499 : 200, started, tokens, account })
  }

  // ---------------- anthropic ----------------

  async function handleMessages(req, res) {
    const account = pickAccount(req)
    const body = parseJsonBody(await readBody(req, cfg.maxBodyBytes))
    if (!Array.isArray(body.messages) || !body.messages.length) throw httpError(400, "messages 必须是非空数组")

    const resolved = resolveModel(catalog().models, body.model, cfg)
    const openaiBody = toOpenAIRequest(body, { model: resolved.id })
    const stream = body.stream === true
    const bodyText = normalizeReasoningBody(JSON.stringify(openaiBody))
    const { header } = credentialsOf(account)
    const started = Date.now()
    const displayModel = body.model || resolved.id

    let upstreamRes
    try {
      upstreamRes = await chat.open({ cookieHeader: header, bodyText, stream })
    } catch (err) {
      return upstreamFailure(res, err, resolved.id, started, account)
    }
    if (!upstreamRes.ok) return upstreamErrorResponse(res, upstreamRes, resolved.id, started, account)

    if (!stream) {
      const raw = await upstreamRes.text()
      let json = null
      try { json = JSON.parse(raw) } catch {}
      if (!json) {
        requestLog({ model: resolved.id, stream: false, status: 502, started, account })
        return sendError(res, 502, "上游返回非 JSON", "api_error")
      }
      withEstimatedUsage(json, estimateUsageFromBody(openaiBody))
      const anth = toAnthropicResponse(json, { model: displayModel })
      requestLog({ model: resolved.id, stream: false, status: 200, started, tokens: json.usage?.total_tokens, account })
      return sendJson(res, 200, anth)
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      ...CORS,
    })

    const reader = upstreamRes.body.getReader()
    const decoder = new TextDecoder()
    const translator = new AnthropicStream({ model: displayModel })
    let aborted = false
    req.on("close", () => {
      if (!res.writableEnded) {
        aborted = true
        reader.cancel().catch(() => {})
      }
    })

    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        const text = translator.push(decoder.decode(value, { stream: true }))
        if (text) res.write(text)
      }
      res.write(translator.end())
    } catch (err) {
      if (!aborted) logger.warn("Anthropic 流转发中断: " + (err?.message ?? err))
    } finally {
      if (!res.writableEnded) res.end()
    }
    requestLog({ model: resolved.id, stream: true, status: aborted ? 499 : 200, started, account })
  }

  // ---------------- admin ----------------

  async function handleLogin(req, res) {
    if (req.method !== "POST") throw httpError(405, "只接受 POST")
    const body = parseJsonBody(await readBody(req, 1024 * 1024))
    let cookies = null
    let source = ""
    let accountId = ""
    let name = ""

    if (body.desktop === true) {
      const login = readDesktopLogin()
      cookies = login.cookies
      source = "desktop"
      accountId = login.accountId
      name = login.name
    } else if (typeof body.cookie === "string" && body.cookie.trim()) {
      cookies = parseCookieString(body.cookie)
      source = "browser"
      const missing = missingRequired(cookies)
      if (missing.length) throw httpError(400, "Cookie 缺少关键字段: " + missing.join(", ") + "（要 DevTools Network 里的整行，不是 document.cookie）")
    } else {
      throw httpError(400, "请求体需要 { cookie: \"...\" } 或 { desktop: true }")
    }

    const header = cookieHeaderOf(cookies)
    let info = { accountId: "", name: "" }
    try {
      info = await fetchUserInfo(api, header)
    } catch (err) {
      const expired = err?.signIn === "expired"
      throw httpError(expired ? 401 : 502, "Cookie 校验失败：" + (err?.message ?? err), expired ? "authentication_error" : "api_error")
    }

    const account = toAccount({ cookies, accountId: info.accountId || accountId, name: info.name || name, source })
    const view = accountStore.add(account)
    accountStore.activate(account.id)
    return sendJson(res, 200, { ok: true, account: view })
  }

  async function handleAdmin(req, res, path) {
    if (path === "/admin/api/status") {
      const account = accountStore.pick()
      return sendJson(res, 200, {
        ok: true,
        version: VERSION,
        uptimeMs: Date.now() - startedAt,
        config: describeConfig(cfg),
        accounts: accountStore.list(),
        activeId: accountStore.state.activeId,
        account: accountStore.view(account),
        catalog: {
          count: Object.keys(catalog().models).length,
          source: catalogState.source,
          asOf: catalogState.catalog.asOf ?? null,
          configPath: catalogState.configPath ?? null,
        },
        tokenCache: tokens.stats(),
      })
    }

    if (path === "/admin/api/models") {
      if (req.method === "POST") reloadCatalog()
      return sendJson(res, 200, openAIList(catalog()))
    }

    if (path === "/admin/api/quota") {
      const account = pickAccount(req)
      const { header } = credentialsOf(account)
      try {
        const quota = await fetchQuota(api, header)
        return sendJson(res, 200, { ok: true, quota, account: accountStore.view(account) })
      } catch (err) {
        const expired = err?.signIn === "expired"
        throw httpError(expired ? 401 : 502, err?.message ?? "积分查询失败", expired ? "authentication_error" : "api_error")
      }
    }

    if (path === "/admin/api/checkin") {
      if (req.method !== "POST") throw httpError(405, "只接受 POST")
      const account = pickAccount(req)
      const { header, csrf } = credentialsOf(account)
      const result = await runCheckin(api, { cookieHeader: header, csrf, budgetMs: cfg.checkinBudgetMs })
      return sendJson(res, 200, result)
    }

    if (path === "/admin/api/login") return handleLogin(req, res)

    if (path === "/admin/api/logs") {
      const url = new URL(req.url, "http://localhost")
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 100) || 100))
      return sendJson(res, 200, { logs: logger.recent(limit) })
    }

    if (path === "/admin/api/accounts") {
      if (req.method === "DELETE") {
        const url = new URL(req.url, "http://localhost")
        const id = String(url.searchParams.get("id") ?? "")
        if (!id) throw httpError(400, "缺少 id")
        return sendJson(res, 200, { ok: true, removed: accountStore.remove(id), accounts: accountStore.list() })
      }
      return sendJson(res, 200, { accounts: accountStore.list(), activeId: accountStore.state.activeId })
    }

    if (path === "/admin/api/accounts/activate") {
      if (req.method !== "POST") throw httpError(405, "只接受 POST")
      const body = parseJsonBody(await readBody(req, 64 * 1024))
      if (!accountStore.activate(String(body.id ?? ""))) throw httpError(404, "没有这个账号")
      return sendJson(res, 200, { ok: true, activeId: accountStore.state.activeId, accounts: accountStore.list() })
    }

    throw httpError(404, "没有这个管理接口: " + path)
  }

  // ---------------- router ----------------

  async function route(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost")
    const path = url.pathname.replace(/\/+$/, "") || "/"

    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS)
      return res.end()
    }
    if (path === "/" || path === "/index.html") {
      const html = dashboardHtml({ version: VERSION })
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": Buffer.byteLength(html),
        "Cache-Control": "no-store",
        ...CORS,
      })
      return res.end(html)
    }
    if (path === "/health") {
      return sendJson(res, 200, {
        ok: true,
        service: "dumate-proxy",
        version: VERSION,
        models: Object.keys(catalog().models).length,
        loggedIn: Boolean(accountStore.pick()),
        uptimeMs: Date.now() - startedAt,
      })
    }
    if (path === "/v1") {
      return sendJson(res, 200, {
        service: "dumate-proxy",
        version: VERSION,
        endpoints: ["/v1/models", "/v1/chat/completions", "/v1/messages"],
        docs: "/",
      })
    }
    if (path === "/v1/models") {
      authorize(req)
      return sendJson(res, 200, openAIList(catalog()))
    }
    if (path === "/v1/chat/completions") {
      authorize(req)
      if (req.method !== "POST") throw httpError(405, "只接受 POST")
      return handleChat(req, res)
    }
    if (path === "/v1/messages") {
      authorize(req)
      if (req.method !== "POST") throw httpError(405, "只接受 POST")
      return handleMessages(req, res)
    }
    if (path.startsWith("/admin/api/")) {
      authorize(req)
      return handleAdmin(req, res, path)
    }
    throw httpError(404, "没有这个路径: " + path)
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err) => {
      const status = err?.status ?? 500
      if (status >= 500) logger.error("请求失败: " + (err?.message ?? err))
      sendError(res, status, err?.message ?? "内部错误", err?.type ?? (status === 500 ? "api_error" : "invalid_request_error"))
    })
  })

  return {
    server,
    store: accountStore,
    consoleApi: api,
    tokenStore: tokens,
    upstream: chat,
    catalog: () => catalogState,
    reloadCatalog,
    authorize,
    keyEquals,
    pickAccount,
  }
}

export function startServer({ cfg, logger, ...rest } = {}) {
  const app = createApp({ cfg, logger, ...rest })
  return new Promise((resolve, reject) => {
    app.server.once("error", reject)
    app.server.listen(cfg.port, cfg.host, () => {
      const address = app.server.address()
      const port = typeof address === "object" && address ? address.port : cfg.port
      logger.info("dumate-proxy 已启动: http://" + cfg.host + ":" + port + "  (面板 /  ·  接口 /v1)")
      resolve({ ...app, port, url: "http://" + cfg.host + ":" + port, close: () => new Promise((done) => app.server.close(() => done())) })
    })
  })
}
