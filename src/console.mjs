// 管控面（console.bce.baidu.com）客户端。
//
// 两个坑都在真实响应里踩过：
//   1. 登录失效时百度返回 302 到登录页，或 HTTP 200 + HTML。跟随后只能拿到 HTML，
//      所以这里 redirect:"manual"，并把 3xx / HTML 一律映射成 signIn=expired。
//   2. POST 需要按域过滤的 Cookie + csrftoken 头 + XHR 头，缺一个就是“登录凭证已过期”。

export function signInError(message = "DuMate 登录态已失效，请重新登录") {
  const err = new Error(message)
  err.signIn = "expired"
  return err
}

export class ConsoleError extends Error {
  constructor(message, { status = 0, code = null } = {}) {
    super(message)
    this.name = "ConsoleError"
    this.status = status
    this.code = code
  }
}

const SIGN_IN_HINT = /登录凭证|重新登录|请登录|not\s*login|<!DOCTYPE|<html|login\.bce/i

function payloadMessage(payload) {
  const msg = payload?.message
  if (typeof msg === "string" && msg) return msg
  if (msg !== undefined && msg !== null) return JSON.stringify(msg)
  return ""
}

export function createConsole({ base, ua, timeoutMs = 20000, fetchImpl = globalThis.fetch } = {}) {
  const root = String(base).replace(/\/+`/, "")

  async function parse(path, res, { allowHtmlHint } = {}) {
    if (res.status >= 300 && res.status < 400) {
      throw signInError("DuMate 登录态已失效（接口 3xx 跳转登录页），请重新登录")
    }
    const text = await res.text()
    let payload = null
    try {
      payload = JSON.parse(text)
    } catch {
      // 非 JSON
    }
    if (payload === null || typeof payload !== "object") {
      if (allowHtmlHint !== false && SIGN_IN_HINT.test(text.slice(0, 512))) {
        throw signInError("DuMate 登录态已失效（接口返回登录页），请重新登录")
      }
      throw new ConsoleError(`DuMate 接口 ${path} 返回非 JSON（HTTP ${res.status}）`, { status: res.status })
    }
    if (!res.ok) throw new ConsoleError(`DuMate 接口 ${path} HTTP ${res.status}`, { status: res.status })
    if (payload.code !== 0 || payload.success === false) {
      const msg = payloadMessage(payload)
      if (SIGN_IN_HINT.test(msg)) throw signInError(`DuMate 登录态已失效：${msg || payload?.code}`)
      throw new ConsoleError(`DuMate 接口错误: ${msg || "code=" + payload?.code}`, {
        status: res.status,
        code: payload?.code ?? null,
      })
    }
    return payload.result
  }

  async function get(path, cookieHeader) {
    const res = await fetchImpl(root + path, {
      method: "GET",
      headers: {
        Cookie: cookieHeader,
        "User-Agent": ua,
        Accept: "application/json",
        Referer: root + "/",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })
    return parse(path, res)
  }

  async function post(path, body, { cookieHeader, csrf } = {}) {
    const res = await fetchImpl(root + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        Origin: root,
        Referer: root + "/",
        Cookie: cookieHeader,
        ...(csrf ? { csrftoken: csrf } : {}),
        "User-Agent": ua,
        Accept: "application/json",
      },
      body: JSON.stringify(body ?? {}),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })
    return parse(path, res)
  }

  return { base: root, get, post }
}
