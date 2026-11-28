// gateway token 缓存：同一份 Cookie 只换一次，并发请求共用同一个 promise（单飞）。
// 服务端给的有效期约 14 小时；这里保守地提前 5 分钟过期，并且每小时主动重取一次。

export function createTokenStore({ consoleApi, ttlMs = 3600000, now = Date.now } = {}) {
  const cache = new Map()
  const pending = new Map()

  function fresh(entry) {
    return entry && now() < entry.expiresAt - 5 * 60_000
  }

  async function get(cookieHeader, { force = false } = {}) {
    if (!force) {
      const hit = cache.get(cookieHeader)
      if (fresh(hit)) return hit
    }
    const inflight = pending.get(cookieHeader)
    if (inflight) return inflight

    const task = (async () => {
      // 换 token 是每次冷启动的第一跳，最容易撞到连接被重置。非登录类错误重试一次，
      // 登录失效（signIn=expired）不重试，直接让上层提示重新登录。
      let result
      try {
        result = await consoleApi.get("/api/dumate/app/token/get", cookieHeader)
      } catch (err) {
        if (err?.signIn === "expired") throw err
        await new Promise((resolve) => setTimeout(resolve, 300))
        result = await consoleApi.get("/api/dumate/app/token/get", cookieHeader)
      }
      const token = String(result?.token ?? "")
      if (!token) throw new Error("DuMate 没有返回 gateway token")
      const parsed = result?.expired_at ? Date.parse(result.expired_at) : NaN
      const expiresAt = Number.isFinite(parsed) && parsed > now() ? parsed : now() + ttlMs
      const entry = { token, expiresAt: Math.min(expiresAt, now() + ttlMs) }
      cache.set(cookieHeader, entry)
      return entry
    })().finally(() => pending.delete(cookieHeader))

    pending.set(cookieHeader, task)
    return task
  }

  function invalidate(cookieHeader) {
    cache.delete(cookieHeader)
    pending.delete(cookieHeader)
  }

  function stats() {
    return { cached: cache.size, inflight: pending.size }
  }

  return { get, invalidate, stats }
}
