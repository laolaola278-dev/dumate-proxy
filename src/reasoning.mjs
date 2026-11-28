// deepseek-v41-flash 的推理档位映射。
//
// 上游只认「思考开/关」：none 显式关闭，low / minimal / medium 归一成 high，
// high / max 原样保留。四个 UI 档位保留是为了切换供应商时不丢选择，
// 不代表上游有四档算力预算。
export const REASONING_MODELS = new Set(["deepseek-v41-flash"])
const LEVELS = new Set(["none", "minimal", "low", "medium", "high", "max"])

function toText(body) {
  if (typeof body === "string") return body
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body)
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body)
  return null
}

export function normalizeReasoningBody(body, { models = REASONING_MODELS } = {}) {
  const text = toText(body)
  if (text === null) return body
  let request
  try {
    request = JSON.parse(text)
  } catch {
    return body
  }
  if (!request || typeof request !== "object") return body
  if (!models.has(request.model) || !LEVELS.has(request.reasoning_effort)) return body

  const enabled = request.reasoning_effort !== "none"
  if (!enabled) delete request.reasoning_effort
  else if (request.reasoning_effort !== "high" && request.reasoning_effort !== "max") request.reasoning_effort = "high"

  // 显式档位优先于 SDK 或变体留下的冲突开关。
  request.thinking = { ...(request.thinking ?? {}), type: enabled ? "enabled" : "disabled" }
  request.enable_thinking = enabled
  return JSON.stringify(request)
}
