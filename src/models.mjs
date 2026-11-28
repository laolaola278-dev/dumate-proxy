// 模型目录：从激活账号的 opencode.json 导入「真实 API id + 上下文/输出上限 + 模态」，
// 只保留元数据；快照落在本工程 data/ 下，源文件被删/卸载客户端后仍能给出清单。
//
// 过滤规则沿用逆向结论（phase2 实测 43 条注册表 → 22 个对话入口）：
//   - model-* 里只有 model-text 是对外对话别名，其余是内部任务路由（routing/ppt/ocr/...）
//   - 排除 embedding / reranker / ocr / LLM mock / dumate-image（图像生成入口不是 chat）
//   - key 与 id 不同且 id 自身也是一条时，key 只是显示别名（例如 glm-5 -> model-text）
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { discoverConfig } from "./paths.mjs"

export const CATALOG_SCHEMA = 1
const VALID_ID = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/
const MAX_SOURCE_BYTES = 2 * 1024 * 1024

const isPositive = (n) => Number.isSafeInteger(n) && n > 0

function normalizeModalities(list) {
  if (!Array.isArray(list)) return ["text"]
  return [...new Set(list.filter((x) => ["text", "image", "audio", "video", "pdf"].includes(x)))]
}

function readCatalogFile(path) {
  const st = statSync(path)
  if (!st.isFile() || st.size <= 0 || st.size > MAX_SOURCE_BYTES) throw new Error("模型清单大小异常: " + path)
  return JSON.parse(readFileSync(path, "utf8"))
}

// 只让元数据过界：endpoint / apiKey / headers / plugins 一律不进目录。
export function importModels(config) {
  const source = config?.provider?.QianfanPersonalQuota?.models
  if (!source || typeof source !== "object" || Array.isArray(source)) throw new Error("没有 QianfanPersonalQuota.models")
  const models = Object.create(null)
  let excluded = 0

  for (const [key, value] of Object.entries(source)) {
    const id = value?.id ?? key
    if (!VALID_ID.test(key) || typeof id !== "string" || !VALID_ID.test(id) || !value || typeof value !== "object") continue
    const internal = (key.startsWith("model-") && key !== "model-text") || /(?:embedding|reranker|ocr|^llm-mock$|^dumate-image)/i.test(key)
    if (internal) {
      excluded++
      continue
    }
    // 别名保留：客户端可能就是用 glm-5 这类 key 调用的，名称里标注真实 API id 即可。
    const context = value.limit?.context ?? value.limit?.input
    const output = value.limit?.output
    if (!isPositive(context) || !isPositive(output)) continue
    const input = normalizeModalities(value.modalities?.input)
    if (!input.includes("text")) continue
    models[key] = {
      id,
      name: key === id ? key : key + " (API: " + id + ")",
      limit: { context, output },
      tool_call: value.tool_call !== false,
      reasoning: id === "deepseek-v41-flash" || value.reasoning === true || value.capabilities?.reasoning === true,
      attachment: input.some((x) => x !== "text"),
      modalities: { input, output: ["text"] },
    }
  }
  if (!Object.keys(models).length) throw new Error("目录里没有可用的对话模型")
  return { schema: CATALOG_SCHEMA, models, excluded }
}

// 快照回读也要过同一把过滤器：被塞进来的额外字段带不出去。
function fromSnapshot(snapshot) {
  if (snapshot?.schema !== CATALOG_SCHEMA) throw new Error("快照 schema 不支持")
  return importModels({ provider: { QianfanPersonalQuota: { models: snapshot.models } } }).models
}

function saveSnapshot(path, catalog) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = path + "." + randomUUID() + ".tmp"
  try {
    writeFileSync(temp, JSON.stringify(catalog, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    renameSync(temp, path)
  } finally {
    try {
      unlinkSync(temp)
    } catch {
      // rename 成功后临时文件已经不在了
    }
  }
}

export function referenceCatalogPath() {
  return new URL("../models.default.json", import.meta.url)
}

export function loadCatalog({ configPath, snapshotPath, userDataDir, env = process.env } = {}) {
  const source = configPath ?? discoverConfig({ userDataDir, env })
  const snap = snapshotPath ?? join(process.cwd(), "data", "catalog.snapshot.json")

  if (source) {
    try {
      const catalog = importModels(readCatalogFile(source))
      catalog.asOf = new Date().toISOString()
      try {
        const old = readCatalogFile(snap)
        if (JSON.stringify(old.models) !== JSON.stringify(catalog.models)) saveSnapshot(snap, catalog)
      } catch {
        try {
          saveSnapshot(snap, catalog)
        } catch {
          // 只读目录不能影响模型发现
        }
      }
      return { catalog, source: "desktop", configPath: source, snapshotPath: snap }
    } catch (err) {
      const reason = err?.message ?? String(err)
      const fallback = loadSnapshotOrReference(snap)
      return { ...fallback, source: fallback.source + " (源文件不可用: " + reason + ")", configPath: source, snapshotPath: snap }
    }
  }
  const fallback = loadSnapshotOrReference(snap)
  return { ...fallback, configPath: null, snapshotPath: snap }
}

function loadSnapshotOrReference(snapshotPath) {
  try {
    const snap = readCatalogFile(snapshotPath)
    return { catalog: { schema: CATALOG_SCHEMA, asOf: snap.asOf, models: fromSnapshot(snap), excluded: snap.excluded ?? 0 }, source: "snapshot" }
  } catch {
    // 没有可用快照
  }
  try {
    const ref = readCatalogFile(referenceCatalogPath())
    return { catalog: { schema: CATALOG_SCHEMA, asOf: ref.asOf, models: fromSnapshot(ref), excluded: ref.excluded ?? 0 }, source: "reference" }
  } catch {
    return { catalog: { schema: CATALOG_SCHEMA, models: {}, excluded: 0 }, source: "none" }
  }
}

// 客户端可以传别名（glm-5 / model-text / deepseek-v41-flash），也可能是 "dumate/xxx" 前缀。
export function resolveModel(catalog, requested, { defaultModel = "model-text", modelPrefix = "" } = {}) {
  let name = String(requested ?? "").trim() || defaultModel
  if (modelPrefix && name.startsWith(modelPrefix)) name = name.slice(modelPrefix.length)
  const models = catalog?.models ?? {}
  if (models[name]) return { requested: name, id: models[name].id, alias: name !== models[name].id, entry: models[name] }
  for (const [key, entry] of Object.entries(models)) {
    if (entry.id === name) return { requested: name, id: entry.id, alias: key !== entry.id, entry }
  }
  return { requested: name, id: name, alias: false, entry: null }
}

export function openAIList(catalog, { created = 1700000000 } = {}) {
  const models = catalog?.models ?? {}
  return {
    object: "list",
    data: Object.entries(models).map(([key, entry]) => ({
      id: key,
      object: "model",
      created,
      owned_by: "dumate",
      name: entry.name,
      context_length: entry.limit?.context ?? null,
      max_output_tokens: entry.limit?.output ?? null,
      reasoning: Boolean(entry.reasoning),
      attachment: Boolean(entry.attachment),
      "x-dumate-api-id": entry.id,
    })),
  }
}
