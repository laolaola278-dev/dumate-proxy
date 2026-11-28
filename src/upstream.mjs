// 模型网关。只有官方 chat 端点能拿到 gateway token：
// 目标 URL 由配置拼出来，客户端传什么都不影响；重定向一律手动处理，避免 token 跟随跳转。
import { signInError } from "./console.mjs"

export function chatEndpoint(gatewayBase) {
  return String(gatewayBase).replace(/\/+$/, "") + "/chat/completions"
}

function combineSignals(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout])
  return timeout
}

export function createUpstream({ gatewayBase, ua, tokenStore, timeoutMs = 120000, retryOnAuth = true, fetchImpl = globalThis.fetch } = {}) {
  const url = chatEndpoint(gatewayBase)

  async function open({ cookieHeader, bodyText, stream = false, signal } = {}) {
    let lastError = null
    const attempts = retryOnAuth ? 2 : 1
    for (let attempt = 0; attempt < attempts; attempt++) {
      const credential = await tokenStore.get(cookieHeader, { force: attempt > 0 })
      const headers = {
        Authorization: "Bearer " + credential.token,
        "Content-Type": "application/json",
        "User-Agent": ua,
        Accept: stream ? "text/event-stream" : "application/json",
      }
      let res
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers,
          body: bodyText,
          redirect: "manual",
          signal: combineSignals(signal, timeoutMs),
        })
      } catch (err) {
        if (err?.name === "AbortError" || err?.name === "TimeoutError") throw err
        const cause = err?.cause?.code ?? err?.cause?.errno ?? err?.cause?.message ?? ""
        throw new Error("上游网络错误: " + (err?.message ?? err) + (cause ? " (" + cause + ")" : ""))
      }

      const authish = res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)
      if (!authish) return res

      tokenStore.invalidate(cookieHeader)
      lastError = signInError("DuMate gateway token 已失效（HTTP " + res.status + "），已清缓存")
      if (attempt + 1 < attempts) continue
      throw lastError
    }
    throw lastError ?? new Error("上游请求失败")
  }

  return { url, open }
}
