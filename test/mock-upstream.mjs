// 本地假上游：模拟 console.bce.baidu.com 与 dumate-svc.baidu.com 的全部已确认接口。
import { createServer } from "node:http"

function readAll(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", () => resolve(""))
  })
}

export async function startMockUpstream() {
  const state = {
    validTokens: new Set(),
    issued: 0,
    revokeAll: false,
    hasIssued: false,
    totalTimes: 3,
    totalPoints: 1000,
    usageInStream: true,
    requireCsrf: true,
    requests: [],
  }

  const server = createServer(async (req, res) => {
    const bodyText = await readAll(req)
    const url = new URL(req.url, "http://mock")
    state.requests.push({ method: req.method, path: url.pathname, headers: req.headers, body: bodyText })

    const json = (obj, status = 200, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers })
      res.end(JSON.stringify(obj))
    }
    const html = () => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end("<!DOCTYPE html><html><body>百度账号登录</body></html>")
    }
    const cookie = String(req.headers.cookie ?? "")

    if (url.pathname === "/api/dumate/app/token/get") {
      if (!cookie.includes("bce-sessionid=")) return html()
      state.issued++
      const token = "tok-" + state.issued
      state.validTokens.add(token)
      return json({ code: 0, result: { token, expired_at: new Date(Date.now() + 3600_000).toISOString() } })
    }

    if (url.pathname === "/api/dumate/user/info") {
      if (!cookie.includes("bce-sessionid=") || cookie.includes("bce-sessionid=bad")) return html()
      return json({ code: 0, result: { bceAccountId: "acct-1", displayName: "测试账号" } })
    }

    if (url.pathname === "/api/dumate/points/quota_overview") {
      if (!cookie.includes("bce-sessionid=")) return html()
      return json({
        code: 0,
        result: {
          totalPoints: String(state.totalPoints),
          usedPoints: "250",
          subscription: [{ status: "active", expireDate: 1893456000, totalPoints: "500" }],
          incremental: [{ status: "active", expireDate: null, totalPoints: "0" }],
        },
      })
    }

    if (url.pathname === "/api/dumate/points/loginBonusInfo") {
      if (!cookie.includes("bce-sessionid=")) return html()
      return json({
        code: 0,
        result: { hasIssued: state.hasIssued, totalTimes: state.totalTimes, totalPoints: String(state.totalPoints) },
      })
    }

    if (url.pathname === "/api/dumate/points/loginBonus" && req.method === "POST") {
      if (state.requireCsrf && req.headers.csrftoken !== "csrf-1") return json({ code: 1, message: "登录凭证已过期" })
      state.hasIssued = true
      state.totalTimes++
      state.totalPoints += 500
      return json({ code: 0, result: {} })
    }

    if (url.pathname === "/gateway/apis/v1/chat/completions" && req.method === "POST") {
      const auth = String(req.headers.authorization ?? "")
      const token = auth.replace(/^Bearer\s+/i, "")
      if (state.revokeAll || !state.validTokens.has(token)) {
        return json({ error: { message: "gateway token invalid", type: "api_error" } }, 401)
      }
      let body = {}
      try {
        body = JSON.parse(bodyText)
      } catch {
        return json({ error: { message: "bad body" } }, 400)
      }
      const content = "你好，我是 DuMate（mock）"
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
        res.write("data: " + JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }) + "\n\n")
        res.write("data: " + JSON.stringify({ id: "chatcmpl-mock", choices: [{ index: 0, delta: { content: "你好，" }, finish_reason: null }] }) + "\n\n")
        res.write("data: " + JSON.stringify({ id: "chatcmpl-mock", choices: [{ index: 0, delta: { content: "我是 DuMate（mock）" }, finish_reason: null }] }) + "\n\n")
        const tail = { id: "chatcmpl-mock", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
        if (state.usageInStream) tail.usage = { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 }
        res.write("data: " + JSON.stringify(tail) + "\n\n")
        res.write("data: [DONE]\n\n")
        return res.end()
      }
      return json({
        id: "chatcmpl-mock",
        object: "chat.completion",
        model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 },
      })
    }

    return json({ error: { message: "mock: 没有这个路径 " + url.pathname } }, 404)
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  const base = "http://127.0.0.1:" + port
  return {
    state,
    base,
    consoleBase: base,
    gatewayBase: base + "/gateway/apis/v1",
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
