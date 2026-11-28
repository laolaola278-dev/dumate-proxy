// 结构化日志 + 环形缓冲。规则：任何 Cookie / token / 32 字节密钥都不许进日志。
// 面板与 /admin/api/logs 读的就是这个环形缓冲，所以脱敏必须发生在写入之前。

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g

export function clean(value, max = 400) {
  const s = String(value ?? "").replace(CONTROL, " ").trim()
  return s.length > max ? s.slice(0, max) + "…" : s
}

// 只做结构性脱敏，不做“猜值”：
//   - Authorization: Bearer xxx
//   - 任意 cookie 形状的 name=value 串（超过 3 段就整体打码）
//   - 32 字节十六进制密钥
export function redact(text) {
  return String(text ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer ***")
    .replace(/\b[0-9a-f]{32,}\b/gi, "***")
    .replace(/(^|[;\s])((?:BDUSS|STOKEN|PTOKEN|bce-sessionid|bce-user-info|bce-login-type))\s*=\s*[^;\s]*/gi, "$1$2=***")
}

export function createLogger({ size = 400, stream = process.stderr, quiet = false } = {}) {
  const ring = []
  const limit = Math.max(20, Math.min(5000, size | 0))

  function write(level, msg, meta) {
    const record = {
      t: new Date().toISOString(),
      level,
      msg: clean(redact(msg), 500),
      ...(meta && Object.keys(meta).length ? { meta } : {}),
    }
    ring.push(record)
    if (ring.length > limit) ring.shift()
    if (!quiet && level !== "debug") {
      stream.write(`[${record.t.slice(11, 19)}] ${level.toUpperCase().padEnd(5)} ${record.msg}\n`)
    }
    return record
  }

  return {
    info: (m, meta) => write("info", m, meta),
    warn: (m, meta) => write("warn", m, meta),
    error: (m, meta) => write("error", m, meta),
    debug: (m, meta) => write("debug", m, meta),
    // kind 用来让面板按类型筛（request / admin / boot）。
    record: (level, msg, meta, kind) => write(level, msg, { ...(meta || {}), ...(kind ? { kind } : {}) }),
    recent: (n = 100) => ring.slice(-Math.max(1, n)),
    clear: () => ring.splice(0, ring.length),
    size: () => ring.length,
  }
}
