// Anthropic /v1/messages 兼容层：把 Claude 形状的请求翻成 OpenAI chat，
// 再把响应（或 SSE 流）翻回 Anthropic 形状。
//
// 覆盖范围：text / image(base64 或 url) / tool_result 文本化 / system。
// 不覆盖：thinking 块回传、tool_use 双向调用（这里只把 assistant 的 tool_use 文本化，
// 不做 function calling 往返）。需要完整工具链时直接用 /v1/chat/completions。
import { randomUUID } from "node:crypto"

const STOP_REASON = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  function_call: "tool_use",
  content_filter: "stop_sequence",
}

export function estimateTokens(text) {
  const s = String(text ?? "")
  if (!s) return 0
  const cjk = (s.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) ?? []).length
  const rest = s.length - cjk
  return Math.max(1, Math.ceil(cjk + rest / 4))
}

export function estimateUsageFromBody(body) {
  const parts = []
  for (const m of body?.messages ?? []) {
    if (typeof m?.content === "string") parts.push(m.content)
    else if (Array.isArray(m?.content)) parts.push(m.content.map((p) => p?.text ?? "").join(""))
  }
  return estimateTokens(parts.join("\n"))
}

function textOfBlocks(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((block) => {
      if (typeof block === "string") return block
      if (block?.type === "text") return block.text ?? ""
      if (block?.type === "image") return "[image]"
      if (block?.type === "tool_result") return textOfBlocks(block.content)
      if (block?.type === "tool_use") return JSON.stringify(block.input ?? {})
      return ""
    })
    .filter(Boolean)
    .join("\n")
}

function contentToOpenAI(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts = []
  let hasImage = false
  for (const block of content) {
    if (typeof block === "string") {
      parts.push({ type: "text", text: block })
      continue
    }
    if (block?.type === "text") {
      parts.push({ type: "text", text: String(block.text ?? "") })
      continue
    }
    if (block?.type === "image" && block.source) {
      const src = block.source
      if (src.type === "base64" && src.data) {
        parts.push({ type: "image_url", image_url: { url: "data:" + (src.media_type || "image/png") + ";base64," + src.data } })
        hasImage = true
      } else if (src.type === "url" && src.url) {
        parts.push({ type: "image_url", image_url: { url: String(src.url) } })
        hasImage = true
      }
      continue
    }
    if (block?.type === "tool_result") {
      parts.push({ type: "text", text: "[tool_result] " + textOfBlocks(block.content) })
      continue
    }
    if (block?.type === "tool_use") {
      parts.push({ type: "text", text: "[tool_use] " + JSON.stringify({ name: block.name, input: block.input ?? {} }) })
    }
  }
  if (!hasImage) {
    return parts.map((p) => p.text ?? "").filter(Boolean).join("\n")
  }
  return parts
}

export function toOpenAIRequest(body, { model } = {}) {
  const messages = []
  const system = textOfBlocks(body?.system)
  if (system) messages.push({ role: "system", content: system })

  for (const m of body?.messages ?? []) {
    const role = m?.role === "assistant" ? "assistant" : "user"
    messages.push({ role, content: contentToOpenAI(m?.content) })
  }

  const out = {
    model,
    messages,
    max_tokens: Number.isFinite(body?.max_tokens) ? body.max_tokens : 1024,
    stream: body?.stream === true,
  }
  if (Number.isFinite(body?.temperature)) out.temperature = body.temperature
  if (Number.isFinite(body?.top_p)) out.top_p = body.top_p
  if (Array.isArray(body?.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences
  if (body?.metadata?.user_id) out.user = String(body.metadata.user_id)
  return out
}

export function toAnthropicResponse(json, { model } = {}) {
  const choice = json?.choices?.[0] ?? {}
  const text = typeof choice?.message?.content === "string"
    ? choice.message.content
    : Array.isArray(choice?.message?.content)
      ? choice.message.content.map((p) => p?.text ?? "").join("")
      : ""
  return {
    id: json?.id ? "msg_" + String(json.id).replace(/[^a-zA-Z0-9]/g, "").slice(0, 24) : "msg_" + randomUUID().replace(/-/g, "").slice(0, 24),
    type: "message",
    role: "assistant",
    model: model ?? json?.model ?? "dumate",
    content: text ? [{ type: "text", text }] : [],
    stop_reason: STOP_REASON[choice?.finish_reason] ?? "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: Number(json?.usage?.prompt_tokens ?? 0) || 0,
      output_tokens: Number(json?.usage?.completion_tokens ?? 0) || 0,
    },
  }
}

function sse(event, data) {
  return "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n"
}

export class AnthropicStream {
  constructor({ model } = {}) {
    this.model = model || "dumate"
    this.id = "msg_" + randomUUID().replace(/-/g, "").slice(0, 24)
    this.buffer = ""
    this.started = false
    this.offset = 0
    this.finishReason = null
    this.usage = null
    this.closed = false
  }

  startEvents() {
    if (this.started) return ""
    this.started = true
    return sse("message_start", {
      type: "message_start",
      message: {
        id: this.id,
        type: "message",
        role: "assistant",
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }) + sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
  }

  push(text) {
    const output = []
    this.buffer += text
    let idx
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, "")
      this.buffer = this.buffer.slice(idx + 1)
      if (!line.trim()) continue
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (payload === "[DONE]") {
        this.closed = true
        continue
      }
      let chunk
      try {
        chunk = JSON.parse(payload)
      } catch {
        continue
      }
      if (chunk?.usage) this.usage = chunk.usage
      const choice = chunk?.choices?.[0]
      if (!choice) continue
      if (choice.finish_reason) this.finishReason = choice.finish_reason
      const delta = choice.delta ?? {}
      const piece = typeof delta.content === "string"
        ? delta.content
        : Array.isArray(delta.content)
          ? delta.content.map((p) => p?.text ?? "").join("")
          : ""
      if (piece) {
        output.push(this.startEvents())
        output.push(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } }))
        this.offset += piece.length
      }
    }
    return output.join("")
  }

  end() {
    const out = [this.startEvents()]
    out.push(sse("content_block_stop", { type: "content_block_stop", index: 0 }))
    out.push(sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: STOP_REASON[this.finishReason] ?? "end_turn", stop_sequence: null },
      usage: { output_tokens: Number(this.usage?.completion_tokens ?? 0) || 0 },
    }))
    out.push(sse("message_stop", { type: "message_stop" }))
    this.started = false
    return out.join("")
  }
}
