// 配置：默认值 < config.json < 环境变量 < 显式 overrides（测试用）。
// 原则：默认只绑 127.0.0.1；绑到非回环地址又没设 key 时直接拒绝启动。
import { readFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
export const VERSION = "1.0.0"

// 与桌面端同款 UA。上游按 UA 分流，改成随便的字符串会在部分接口掉进 Web 分支。
export const DUMATE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "DuMate/1.0.82 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36"

export const DEFAULTS = {
  host: "127.0.0.1",
  port: 8799,
  key: "",
  dataDir: "data",
  consoleBase: "https://console.bce.baidu.com",
  gatewayBase: "https://dumate-svc.baidu.com/gateway/apis/v1",
  loginUrl: "https://login.bce.baidu.com/?from=oa_dumate&redirect=https%3A%2F%2Fconsole.bce.baidu.com%2F",
  // Cookie 域匹配用的主机名；默认从 consoleBase 推导，测试时可指向真实域名而请求打到本地 mock。
  consoleHost: "",
  ua: DUMATE_UA,
  requestTimeoutMs: 120000,
  consoleTimeoutMs: 20000,
  tokenTtlMs: 3600000,
  checkinBudgetMs: 25000,
  maxBodyBytes: 32 * 1024 * 1024,
  logSize: 400,
  defaultModel: "model-text",
  modelPrefix: "",
  retryOnAuth: true,
  // 测试用：允许 http:// 上游。生产默认只接受 https，防止配置被改成明文链路。
  allowInsecureBase: false,
  quiet: false,
}

const ENV_KEYS = {
  DUMATE_PROXY_HOST: "host",
  DUMATE_PROXY_PORT: "port",
  DUMATE_PROXY_KEY: "key",
  DUMATE_PROXY_DATA_DIR: "dataDir",
  DUMATE_CONSOLE_BASE: "consoleBase",
  DUMATE_CONSOLE_HOST: "consoleHost",
  DUMATE_GATEWAY_BASE: "gatewayBase",
  DUMATE_LOGIN_URL: "loginUrl",
  DUMATE_REQUEST_TIMEOUT_MS: "requestTimeoutMs",
  DUMATE_CONSOLE_TIMEOUT_MS: "consoleTimeoutMs",
  DUMATE_TOKEN_TTL_MS: "tokenTtlMs",
  DUMATE_CHECKIN_BUDGET_MS: "checkinBudgetMs",
  DUMATE_LOG_SIZE: "logSize",
  DUMATE_DEFAULT_MODEL: "defaultModel",
  DUMATE_MODEL_PREFIX: "modelPrefix",
  DUMATE_QUIET: "quiet",
}

const INT_KEYS = new Set([
  "port", "requestTimeoutMs", "consoleTimeoutMs", "tokenTtlMs",
  "checkinBudgetMs", "maxBodyBytes", "logSize",
])
const BOOL_KEYS = new Set(["retryOnAuth", "allowInsecureBase", "quiet"])

export function isLoopbackAddress(host) {
  const h = String(host ?? "").trim().toLowerCase()
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]"
}

function parseBool(value, fallback) {
  if (typeof value === "boolean") return value
  const s = String(value ?? "").trim().toLowerCase()
  if (["1", "true", "yes", "on"].includes(s)) return true
  if (["0", "false", "no", "off"].includes(s)) return false
  return fallback
}

function parseUrl(value, name, { allowInsecure }) {
  let url
  try {
    url = new URL(String(value))
  } catch {
    throw new Error(`${name} 不是合法 URL: ${value}`)
  }
  if (url.protocol !== "https:" && !(allowInsecure && url.protocol === "http:")) {
    throw new Error(`${name} 必须是 https://（当前 ${url.protocol}//）`)
  }
  if (url.username || /^[a-z]+:\/\/[^/?#]*@/i.test(url.href)) throw new Error(name + " 不允许内嵌账号密码")
  return url.toString().replace(/\/+$/, "")
}

export function loadConfig({ env = process.env, file = join(ROOT, "config.json"), overrides = {} } = {}) {
  let fromFile = {}
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fromFile = parsed
  } catch {
    // 没有 config.json 就用默认值
  }

  const cfg = { ...DEFAULTS, ...fromFile }
  for (const [envKey, field] of Object.entries(ENV_KEYS)) {
    const raw = env[envKey]
    if (raw === undefined || raw === "") continue
    cfg[field] = raw
  }
  Object.assign(cfg, overrides)

  for (const key of INT_KEYS) {
    const n = Number(cfg[key])
    cfg[key] = Number.isFinite(n) ? Math.trunc(n) : DEFAULTS[key]
  }
  for (const key of BOOL_KEYS) cfg[key] = parseBool(cfg[key], DEFAULTS[key])

  if (cfg.port < 0 || cfg.port > 65535) throw new Error(`端口越界: ${cfg.port}`)
  if (!Number.isFinite(cfg.tokenTtlMs) || cfg.tokenTtlMs < 60_000) cfg.tokenTtlMs = DEFAULTS.tokenTtlMs

  cfg.key = String(cfg.key ?? "").trim()
  cfg.defaultModel = String(cfg.defaultModel ?? "").trim() || DEFAULTS.defaultModel
  cfg.modelPrefix = String(cfg.modelPrefix ?? "").trim()
  cfg.host = String(cfg.host ?? "").trim() || DEFAULTS.host
  cfg.dataDir = isAbsolute(cfg.dataDir) ? cfg.dataDir : join(ROOT, cfg.dataDir)

  cfg.consoleBase = parseUrl(cfg.consoleBase, "consoleBase", { allowInsecure: cfg.allowInsecureBase })
  cfg.consoleHost = String(cfg.consoleHost ?? "").trim() || new URL(cfg.consoleBase).hostname
  cfg.gatewayBase = parseUrl(cfg.gatewayBase, "gatewayBase", { allowInsecure: cfg.allowInsecureBase })

  if (!isLoopbackAddress(cfg.host) && !cfg.key) {
    throw new Error("绑定到非回环地址时必须设置 DUMATE_PROXY_KEY，否则任何人都能用你的积分")
  }
  return cfg
}

// 给日志/面板用的脱敏摘要，绝不返回 key 本身。
export function describeConfig(cfg) {
  return {
    host: cfg.host,
    port: cfg.port,
    keySet: Boolean(cfg.key),
    dataDir: cfg.dataDir,
    consoleBase: cfg.consoleBase,
    gatewayBase: cfg.gatewayBase,
    defaultModel: cfg.defaultModel,
    modelPrefix: cfg.modelPrefix,
    requestTimeoutMs: cfg.requestTimeoutMs,
    checkinBudgetMs: cfg.checkinBudgetMs,
  }
}
