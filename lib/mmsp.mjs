/**
 * OpenAI Chat Completions ↔ MMSP (/api/v1/stream) 协议转换器
 * 参考 @prismshadow/mmsp 协议规范与 penguin-bridge 验证逻辑。
 */
import crypto from "node:crypto"

const THINKING_LEVELS = new Set(["none", "low", "medium", "high", "xhigh", "max"])

// 进程内缓存：保存上游返回的 fidelity（如 Gemini thought_signature、DeepSeek encrypted_content）
// 以在多轮工具调用/思考回放时自动补齐，对客户端完全透明。
const MAX_FIDELITY_CACHE = 512
const toolFidelityCache = new Map()
const thinkingFidelityCache = new Map()

function cacheSet(map, key, value) {
  if (!key || !value || typeof value !== "object") return
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > MAX_FIDELITY_CACHE) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

function thinkingDigest(text) {
  return crypto.createHash("sha1").update(String(text)).digest("hex").slice(0, 20)
}

function contentToItems(content) {
  if (content == null) return []
  if (typeof content === "string") {
    return content.length > 0 ? [{ type: "text.done", text: content }] : []
  }
  if (!Array.isArray(content)) return []
  const items = []
  for (const part of content) {
    if (!part) continue
    if (typeof part === "string") {
      if (part.length > 0) items.push({ type: "text.done", text: part })
      continue
    }
    if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      items.push({ type: "text.done", text: part.text })
    } else if (part.type === "input_text" && typeof part.text === "string" && part.text.length > 0) {
      items.push({ type: "text.done", text: part.text })
    } else if (part.type === "image_url" && part.image_url?.url) {
      items.push({ type: "image_url.done", image_url: part.image_url.url })
    } else if (part.type === "input_image" && (part.image_url || part.url)) {
      items.push({ type: "image_url.done", image_url: part.image_url || part.url })
    }
  }
  return items
}

function reasoningOf(message) {
  for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
    const value = message[field]
    if (typeof value === "string" && value.length > 0) return value
  }
  return ""
}

function toolChoiceOf(toolChoice) {
  if (toolChoice == null) return undefined
  if (typeof toolChoice === "string") return toolChoice
  if (typeof toolChoice === "object") {
    if (toolChoice.type === "function" && toolChoice.function?.name) return [toolChoice.function.name]
    if (toolChoice.type === "allowed_tools" || toolChoice.type === "allowed-tools") return "auto"
  }
  return undefined
}

function thinkingLevelOf(body) {
  const raw = body.thinking_level ?? body.reasoning_effort ?? body.reasoning?.effort
  if (typeof raw !== "string") return undefined
  const level = raw.trim().toLowerCase()
  if (THINKING_LEVELS.has(level)) return level
  if (level === "minimal") return "none"
  return undefined
}

function sessionIdOf(body, systemPrompt) {
  if (typeof body.session_id === "string" && body.session_id) return body.session_id
  if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key) return body.prompt_cache_key
  if (typeof body.metadata?.session_id === "string" && body.metadata.session_id) return body.metadata.session_id
  if (systemPrompt) return crypto.createHash("sha1").update(systemPrompt).digest("hex").slice(0, 32)
  return undefined
}

/**
 * 将 OpenAI Chat Completions 请求体转换为 MMSP { model, messages, config }。
 */
export function toMmspRequest(body, modelOverride) {
  const systemParts = []
  const messages = []

  const pushUserItems = (items) => {
    if (items.length === 0) return
    const last = messages[messages.length - 1]
    if (last && last.role === "user") {
      last.content_items.push(...items)
    } else {
      messages.push({ role: "user", content_items: items })
    }
  }

  for (const message of body.messages || []) {
    if (!message || typeof message !== "object") continue
    const role = message.role

    if (role === "system" || role === "developer") {
      const text = typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("")
          : ""
      if (text) systemParts.push(text)
      continue
    }

    if (role === "user") {
      pushUserItems(contentToItems(message.content))
      continue
    }

    if (role === "assistant") {
      const items = []
      const reasoning = reasoningOf(message)
      if (reasoning) {
        const fidelity = thinkingFidelityCache.get(thinkingDigest(reasoning))
        items.push({
          type: "thinking.done",
          thinking: reasoning,
          ...(fidelity ? { fidelity } : {}),
        })
      }
      items.push(...contentToItems(message.content))
      for (const call of message.tool_calls || []) {
        const name = call?.function?.name
        if (!name) continue
        const args = typeof call.function.arguments === "string"
          ? call.function.arguments
          : JSON.stringify(call.function.arguments ?? {})
        const callId = call.id || `call_${crypto.randomUUID()}`
        const sig = call.extra_content?.google?.thought_signature
        const cachedFidelity = toolFidelityCache.get(callId)
        const fidelity = sig ? { ...(cachedFidelity ?? {}), signature: sig } : cachedFidelity
        items.push({
          type: "tool_call.done",
          name,
          arguments: args && args.length > 0 ? args : "{}",
          tool_call_id: callId,
          ...(fidelity ? { fidelity } : {}),
        })
      }
      if (items.length > 0) messages.push({ role: "assistant", content_items: items })
      continue
    }

    if (role === "tool") {
      let text = ""
      if (typeof message.content === "string") {
        text = message.content
      } else if (Array.isArray(message.content)) {
        text = message.content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("\n")
      }
      const images = Array.isArray(message.content)
        ? message.content
            .map((p) => (p?.type === "image_url" ? p.image_url?.url : p?.type === "input_image" ? (p.image_url || p.url) : ""))
            .filter((u) => typeof u === "string" && u.length > 0)
        : []
      pushUserItems([{
        type: "tool_result.done",
        text: text && text.length > 0 ? text : "(no tool output)",
        ...(images.length > 0 ? { images } : {}),
        tool_call_id: message.tool_call_id || "",
      }])
      continue
    }

    pushUserItems(contentToItems(message.content))
  }

  const systemPrompt = systemParts.join("\n\n")
  const config = {}
  if (systemPrompt) config.system_prompt = systemPrompt

  const maxTokens = body.max_completion_tokens ?? body.max_tokens
  if (Number.isFinite(maxTokens) && maxTokens > 0) config.max_tokens = Math.floor(maxTokens)
  if (Number.isFinite(body.temperature)) config.temperature = body.temperature

  const tools = (body.tools || [])
    .map((tool) => tool?.function ?? tool)
    .filter((fn) => fn && typeof fn.name === "string" && fn.name.length > 0)
    .map((fn) => ({
      name: fn.name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: fn.parameters && typeof fn.parameters === "object"
        ? fn.parameters
        : { type: "object", properties: {} },
    }))
  if (tools.length > 0) {
    config.tools = tools
    const choice = toolChoiceOf(body.tool_choice)
    if (choice !== undefined) config.tool_choice = choice
  }

  const thinking = thinkingLevelOf(body)
  if (thinking) {
    config.thinking_level = thinking
    config.thinking_summary = true
  }

  const sessionId = sessionIdOf(body, systemPrompt)
  if (sessionId) config.session_id = sessionId

  return { model: modelOverride || body.model, messages, config }
}

/** 逐条提取 SSE 里的 data 载荷 */
export async function* sseDataLines(stream) {
  const reader = stream.getReader()
  const decoder = new TextDecoder("utf-8")
  let buffer = ""
  try {
    for (;;) {
      const { value, done } = await reader.read()
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
      let idx
      while ((idx = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        if (line.endsWith("\r")) line = line.slice(0, -1)
        if (!line || line.startsWith(":")) continue
        if (!line.startsWith("data:")) continue
        yield line.slice(5).trim()
      }
      if (done) break
    }
    const tail = buffer.trim()
    if (tail.startsWith("data:")) yield tail.slice(5).trim()
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function usageOf(metadata) {
  if (!metadata || typeof metadata !== "object") return undefined
  const prompt = Number(metadata.prompt_tokens) || 0
  const response = Number(metadata.response_tokens) || 0
  const thoughts = Number(metadata.thoughts_tokens) || 0
  const cached = Number(metadata.cached_tokens) || 0
  return {
    prompt_tokens: prompt + cached,
    completion_tokens: response + thoughts,
    total_tokens: prompt + cached + response + thoughts,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: thoughts },
  }
}

function finishReasonOf(reason, hasToolCalls) {
  switch (reason) {
    case "stop": return "stop"
    case "length": return "length"
    case "tool_call": return "tool_calls"
    default: return hasToolCalls ? "tool_calls" : "stop"
  }
}

export class MmspTranslator {
  constructor(model) {
    this.id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
    this.created = Math.floor(Date.now() / 1000)
    this.model = model
    this.buffer = null
    this.textSent = ""
    this.thinkingSent = ""
    this.toolCalls = []
    this.toolIndex = -1
    this.usage = undefined
    this.finishReason = null
    this.emittedRole = false
  }

  chunk(delta, finishReason = null) {
    if (!this.buffer) return
    this.buffer.push({
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })
  }

  push(event) {
    this.buffer = []
    if (event.role === "assistant" && !this.emittedRole) {
      this.emittedRole = true
      this.chunk({ role: "assistant", content: "" })
    }
    if (event.event_type === "stop") {
      this.usage = usageOf(event.usage_metadata)
      this.finishReason = finishReasonOf(event.finish_reason, this.toolCalls.length > 0)
    } else {
      for (const item of event.content_items || []) this.pushItem(item)
    }
    const out = this.buffer
    this.buffer = null
    return out
  }

  pushItem(item) {
    if (!item || typeof item.type !== "string") return
    const kind = item.type.replace(/\.(delta|done)$/, "")
    const isDone = item.type.endsWith(".done")

    if (kind === "text") {
      const value = typeof item.text === "string" ? item.text : ""
      if (isDone) {
        const piece = value.startsWith(this.textSent) ? value.slice(this.textSent.length) : value
        this.textSent = value
        if (piece.length > 0) this.chunk({ content: piece })
      } else {
        this.textSent += value
        if (value.length > 0) this.chunk({ content: value })
      }
      return
    }

    if (kind === "thinking") {
      const value = typeof item.thinking === "string" ? item.thinking : ""
      if (isDone) {
        if (item.fidelity && value) cacheSet(thinkingFidelityCache, thinkingDigest(value), item.fidelity)
        const piece = value.startsWith(this.thinkingSent) ? value.slice(this.thinkingSent.length) : value
        this.thinkingSent = value
        if (piece.length > 0) this.chunk({ reasoning_content: piece })
      } else {
        this.thinkingSent += value
        if (value.length > 0) this.chunk({ reasoning_content: value })
      }
      return
    }

    if (kind === "tool_call") {
      const name = typeof item.name === "string" ? item.name : ""
      const id = typeof item.tool_call_id === "string" ? item.tool_call_id : ""
      const args = typeof item.arguments === "string" ? item.arguments : ""
      const current = this.toolCalls[this.toolIndex]
      const opensNew = this.toolIndex < 0
        || Boolean(current?.done)
        || (!isDone && name.length > 0 && (id.length === 0 || id !== current?.id))
        || (!isDone && id.length > 0 && id !== current?.id)
        || (isDone && id.length > 0 && id !== current?.id)

      if (opensNew) {
        this.toolIndex += 1
        const call = {
          id: id || `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
          name,
          args,
          done: isDone,
        }
        this.toolCalls.push(call)
        if (item.fidelity) cacheSet(toolFidelityCache, call.id, item.fidelity)
        const payload = {
          index: this.toolIndex,
          id: call.id,
          type: "function",
          function: { name, arguments: args },
        }
        if (item.fidelity?.signature) {
          payload.extra_content = { google: { thought_signature: item.fidelity.signature } }
        }
        this.chunk({ tool_calls: [payload] })
        return
      }

      if (item.fidelity && current?.id) cacheSet(toolFidelityCache, current.id, item.fidelity)

      if (!isDone) {
        current.args += args
        if (args.length > 0) {
          this.chunk({ tool_calls: [{ index: this.toolIndex, function: { arguments: args } }] })
        }
        return
      }

      const piece = args.startsWith(current.args) ? args.slice(current.args.length) : args
      if (args.length >= current.args.length) current.args = args
      current.done = true
      if (piece.length > 0) {
        this.chunk({ tool_calls: [{ index: this.toolIndex, function: { arguments: piece } }] })
      }
      return
    }

    if (kind === "webtool" && isDone && Array.isArray(item.webdata) && item.webdata.length > 0 && !this.textSent) {
      const refs = item.webdata
        .slice(0, 8)
        .map((w, idx) => `${idx + 1}. [${w?.title || w?.url || "来源"}](${w?.url || ""})${w?.content ? `\n${String(w.content).slice(0, 300)}` : ""}`)
        .join("\n\n")
      if (refs) {
        this.textSent = refs
        this.chunk({ content: refs })
      }
    }
  }

  finalize() {
    const finish = this.finishReason || (this.toolCalls.length > 0 ? "tool_calls" : "stop")
    return [
      {
        id: this.id,
        object: "chat.completion.chunk",
        created: this.created,
        model: this.model,
        choices: [{ index: 0, delta: {}, finish_reason: finish }],
      },
      {
        id: this.id,
        object: "chat.completion.chunk",
        created: this.created,
        model: this.model,
        choices: [],
        usage: this.usage || {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 },
        },
      },
    ]
  }

  completion() {
    const message = { role: "assistant", content: this.textSent.length > 0 ? this.textSent : null }
    if (this.thinkingSent.length > 0) message.reasoning_content = this.thinkingSent
    if (this.toolCalls.length > 0) {
      message.tool_calls = this.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.args || "{}" },
      }))
    }
    return {
      id: this.id,
      object: "chat.completion",
      created: this.created,
      model: this.model,
      choices: [{
        index: 0,
        message,
        finish_reason: this.finishReason || (this.toolCalls.length > 0 ? "tool_calls" : "stop"),
      }],
      usage: this.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }
  }
}

/**
 * 将上游 MMSP 流响应实时转换为 OpenAI SSE ReadableStream 或 JSON Response。
 */
export async function mmspResponseToOpenAI(upstreamResponse, { model, stream = true }) {
  const translator = new MmspTranslator(model)
  let sawStop = false
  if (!stream) {
    for await (const data of sseDataLines(upstreamResponse.body)) {
      if (data === "[DONE]") break
      let event
      try { event = JSON.parse(data) } catch { continue }
      if (event?.error) {
        const status = Number(event.error.status) || 502
        return Response.json(
          { error: { message: event.error.message || "Penguin Go 上游流中报错", type: event.error.type || "upstream_error" } },
          { status },
        )
      }
      if (event?.event_type === "stop") sawStop = true
      translator.push(event)
    }
    if (!sawStop && !translator.textSent && !translator.thinkingSent && translator.toolCalls.length === 0) {
      return Response.json(
        { error: { message: "Penguin Go 上游流未返回任何内容或结束事件", type: "upstream_error" } },
        { status: 502 },
      )
    }
    return Response.json(translator.completion(), { status: 200 })
  }

  const encoder = new TextEncoder()
  const readable = new ReadableStream({
    async start(controller) {
      const writeEvent = (chunk) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
      }
      try {
        controller.enqueue(encoder.encode(": mmsp-open\n\n"))
        for await (const data of sseDataLines(upstreamResponse.body)) {
          if (data === "[DONE]") break
          let event
          try { event = JSON.parse(data) } catch { continue }
          if (event?.error) {
            const errChunk = {
              error: {
                message: event.error.message || "Penguin Go 上游流中报错",
                type: event.error.type || "upstream_error",
              },
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(errChunk)}\n\n`))
            controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            controller.close()
            return
          }
          if (event?.event_type === "stop") sawStop = true
          for (const chunk of translator.push(event)) writeEvent(chunk)
        }
        if (!sawStop && !translator.textSent && !translator.thinkingSent && translator.toolCalls.length === 0) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            error: { message: "Penguin Go 上游流未返回任何内容或结束事件", type: "upstream_error" },
          })}\n\n`))
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
          controller.close()
          return
        }
        for (const chunk of translator.finalize()) writeEvent(chunk)
        controller.enqueue(encoder.encode("data: [DONE]\n\n"))
        controller.close()
      } catch (error) {
        if (error?.name === "AbortError") {
          try { controller.close() } catch {}
          return
        }
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            error: { message: String(error?.message || error), type: "bridge_error" },
          })}\n\n`))
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
          controller.close()
        } catch {}
      }
    },
    cancel() {
      void upstreamResponse.body?.cancel?.().catch(() => {})
    },
  })

  return new Response(readable, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
    },
  })
}
