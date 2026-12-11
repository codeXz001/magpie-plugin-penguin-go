import test from "node:test"
import assert from "node:assert/strict"
import { toMmspRequest, MmspTranslator, mmspResponseToOpenAI } from "../lib/mmsp.mjs"
import { unitsToAmount, formatMoney, parseCookieInput, buildSeedModels } from "../lib/api.mjs"
import { PenguinGoPlugin } from "../index.mjs"

test("toMmspRequest 提取 system_prompt、合并相邻 user/tool_result 并映射 thinking_level", () => {
  const mmsp = toMmspRequest({
    model: "deepseek-v4-pro",
    reasoning_effort: "high",
    temperature: 0.2,
    max_tokens: 1024,
    messages: [
      { role: "system", content: "You are concise." },
      { role: "user", content: "Check Beijing" },
      {
        role: "assistant",
        reasoning_content: "Let me call get_weather.",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "get_weather", arguments: "{\"city\":\"Beijing\"}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "{\"temp\":20}" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
    ],
  })

  assert.equal(mmsp.model, "deepseek-v4-pro")
  assert.equal(mmsp.config.system_prompt, "You are concise.")
  assert.equal(mmsp.config.thinking_level, "high")
  assert.equal(mmsp.config.thinking_summary, true)
  assert.equal(mmsp.config.max_tokens, 1024)
  assert.equal(mmsp.messages.length, 3)
  assert.equal(mmsp.messages[1].content_items[0].type, "thinking.done")
  assert.equal(mmsp.messages[1].content_items[1].type, "tool_call.done")
  assert.equal(mmsp.messages[2].role, "user")
  assert.equal(mmsp.messages[2].content_items[0].type, "tool_result.done")
  assert.equal(mmsp.messages[2].content_items[0].tool_call_id, "call_1")
})

test("MmspTranslator 对 delta + done 去重并保留 fidelity 缓存供下一轮回放", async () => {
  const events = [
    { role: "assistant", event_type: "delta", content_items: [{ type: "thinking.delta", thinking: "Plan" }] },
    { role: "assistant", event_type: "delta", content_items: [{ type: "thinking.done", thinking: "Plan", fidelity: { encrypted_content: "enc_1" } }] },
    { role: "assistant", event_type: "delta", content_items: [{ type: "text.delta", text: "Hel" }] },
    { role: "assistant", event_type: "delta", content_items: [{ type: "text.delta", text: "lo" }] },
    { role: "assistant", event_type: "delta", content_items: [{ type: "text.done", text: "Hello!" }] },
    {
      role: "assistant",
      event_type: "delta",
      content_items: [
        { type: "tool_call.done", name: "ping", arguments: "{\"x\":1}", tool_call_id: "call_abc", fidelity: { signature: "sig_123" } },
      ],
    },
    {
      role: "assistant",
      event_type: "stop",
      finish_reason: "tool_call",
      usage_metadata: { prompt_tokens: 10, thoughts_tokens: 2, response_tokens: 5, cached_tokens: 4 },
    },
  ]

  const translator = new MmspTranslator("gemini-3.6-flash")
  const chunks = []
  for (const ev of events) chunks.push(...translator.push(ev))
  chunks.push(...translator.finalize())

  const text = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("")
  const thinking = chunks.map((c) => c.choices?.[0]?.delta?.reasoning_content ?? "").join("")
  assert.equal(text, "Hello!")
  assert.equal(thinking, "Plan")
  assert.equal(translator.toolCalls.length, 1)
  assert.equal(translator.toolCalls[0].args, "{\"x\":1}")

  // 验证下一轮回放自动带上缓存的 fidelity
  const replay = toMmspRequest({
    model: "gemini-3.6-flash",
    messages: [
      {
        role: "assistant",
        reasoning_content: "Plan",
        tool_calls: [{ id: "call_abc", type: "function", function: { name: "ping", arguments: "{\"x\":1}" } }],
      },
    ],
  })
  assert.deepEqual(replay.messages[0].content_items[0].fidelity, { encrypted_content: "enc_1" })
  assert.deepEqual(replay.messages[0].content_items[1].fidelity, { signature: "sig_123" })
})

test("mmspResponseToOpenAI 支持流式与非流式输出", async () => {
  const sseBody = [
    'data: {"role":"assistant","event_type":"delta","content_items":[{"type":"text.delta","text":"OK"}]}',
    'data: {"role":"assistant","event_type":"delta","content_items":[{"type":"text.done","text":"OK"}]}',
    'data: {"role":"assistant","event_type":"stop","finish_reason":"stop","usage_metadata":{"prompt_tokens":3,"response_tokens":1,"thoughts_tokens":0,"cached_tokens":0}}',
    "data: [DONE]",
    "",
  ].join("\n\n")

  const streamRes = await mmspResponseToOpenAI(new Response(sseBody, { status: 200 }), {
    model: "deepseek-v4-pro",
    stream: true,
  })
  const streamText = await streamRes.text()
  assert.match(streamText, /"content":"OK"/)
  assert.match(streamText, /\[DONE\]/)

  const jsonRes = await mmspResponseToOpenAI(new Response(sseBody, { status: 200 }), {
    model: "deepseek-v4-pro",
    stream: false,
  })
  const jsonBody = await jsonRes.json()
  assert.equal(jsonBody.choices[0].message.content, "OK")
  assert.equal(jsonBody.usage.total_tokens, 4)
})

test("余额换算、Cookie 解析与插件钩子契约", async () => {
  assert.equal(unitsToAmount(15000000000000, { displayCurrency: "CNY", cnyPerUsd: 7 }), 15)
  assert.equal(formatMoney(15, { displayCurrency: "CNY" }), "¥15.00")
  assert.equal(parseCookieInput("Cookie: sid=abc; x=1"), "sid=abc; x=1")
  assert.ok(buildSeedModels()["deepseek-v4-pro"])

  const plugin = await PenguinGoPlugin()
  assert.equal(plugin.auth.provider, "penguin-go")
  assert.equal(plugin.auth.methods.length, 3)
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(typeof plugin.auth.checkin, "function")
  assert.equal(typeof plugin.provider.models, "function")

  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider["penguin-go"].npm, "@ai-sdk/openai-compatible")
})
