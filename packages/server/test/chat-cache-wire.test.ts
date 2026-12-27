// Free chat prompt cache wire law:
// 1. /chats Playground & Agent (Anthropic) carry real cache_control breakpoints on the HTTP wire (CallCadenceRef === "session"),
//    including Step 2 after a cold server restart + POST /chats/:id/resume?answers=1.
// 2. /chats Playground & Agent (Gemini) NEVER send cache_control: { mode: "off" } in Gemini wire request bodies.
import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "vite-plus/test"
import { bind, type Connection, type Model } from "@effect-tavern/provider"
import type { ChatView } from "@effect-tavern/runtime/src/api-chats.ts"
import { TITLE_TASK } from "@effect-tavern/runtime/src/chat-title.ts"
import { defineOp, type AnyOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import { Effect, Schema } from "effect"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { post, sse } from "./chat-driver.ts"
import { withServer, withTempDir } from "./helpers.ts"

const sseResp = (chunks: string[]) =>
  new Response(chunks.join(""), { status: 200, headers: { "content-type": "text/event-stream" } })
const jsonResp = (v: unknown) =>
  new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } })

const anthropicReply = (
  body: { model: string; stream?: boolean },
  text: string,
  calls: { id: string; name: string; input: unknown }[] = [],
) => {
  const content = [
    ...(text ? [{ type: "text" as const, text }] : []),
    ...calls.map((c) => ({ type: "tool_use" as const, id: c.id, name: c.name, input: c.input })),
  ]
  const stop = calls.length ? "tool_use" : "end_turn"
  if (!body.stream) {
    return jsonResp({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: body.model,
      content,
      stop_reason: stop,
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 12 },
    })
  }
  const ev = (t: string, d: unknown) => `event: ${t}\ndata: ${JSON.stringify(d)}\n\n`
  return sseResp([
    ev("message_start", {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: body.model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 100, output_tokens: 0 },
      },
    }),
    ...content.flatMap((block, index) => [
      ev("content_block_start", {
        type: "content_block_start",
        index,
        content_block: block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} },
      }),
      ev("content_block_delta", {
        type: "content_block_delta",
        index,
        delta:
          block.type === "text"
            ? { type: "text_delta", text: block.text }
            : { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
      }),
      ev("content_block_stop", { type: "content_block_stop", index }),
    ]),
    ev("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 12 },
    }),
    ev("message_stop", { type: "message_stop" }),
  ])
}

const geminiReply = (url: string, text: string) => {
  const res = {
    candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
  }
  return url.includes("streamGenerateContent") ? sseResp([`data: ${JSON.stringify(res)}\n\n`]) : jsonResp(res)
}

const hasCacheControl = (body: string): boolean => body.includes('"cache_control"')
const isTitleRequest = (body: string): boolean => body.includes(TITLE_TASK.slice(0, 24))

const stamp = defineOp({
  name: "cards.stamp",
  title: "Stamp a card",
  description: "Mutating op requiring approval.",
  input: Schema.Struct({ mark: Schema.String }),
  output: Schema.Struct({ stamped: Schema.String }),
  effects: { mutatesAsset: true },
  tier: "direct",
  run: ({ mark }) => Effect.succeed({ stamped: mark }),
})
const ops: readonly AnyOp[] = [...catalog, stamp as AnyOp]

test("/chats Playground & Agent (including post-cold-resume step) emit Anthropic cache_control breakpoints", () =>
  withTempDir("chat-cache-ant-", async (dir) => {
    const file = join(dir, "t.db")
    const bodies: string[] = []
    let turn = 0
    const makeModel = (): Model => {
      const conn: Connection = {
        id: "ant",
        format: "anthropic",
        endpoint: { url: "https://api.example", resolution: "format-default" },
        credential: { type: "api_key", key: "k" },
        model: "claude-haiku-4-5",
      }
      return bind(conn, {
        fetch: async (_input, init) => {
          const body = typeof init?.body === "string" ? init.body : ""
          const parsed = JSON.parse(body) as { model: string; stream?: boolean }
          if (isTitleRequest(body)) return anthropicReply(parsed, "Auto title")
          bodies.push(body)
          const step = turn++
          if (step === 0) return anthropicReply(parsed, "Playground hello.")
          if (step === 1)
            return anthropicReply(parsed, "", [{ id: "tool_approve", name: "cards_stamp", input: { mark: "A" } }])
          return anthropicReply(parsed, "Stamped after cold resume.")
        },
      })
    }

    // 1. Playground turn + Agent turn that suspends on approval
    let agentConv: number | undefined
    const firstData = open(file)
    const firstLib = library({ data: firstData, chatOps: ops, model: () => makeModel() })
    try {
      await withServer(firstLib, async (base) => {
        const pg = sse(
          await post(`${base}/chats?answers=1`, {
            input: { text: "Hello playground" },
            settings: { systemPrompt: "You are a steady narrator. ".repeat(80) },
          }),
        )
        await pg.rest()
        assert.equal(bodies.length, 1)
        assert.ok(hasCacheControl(bodies[0]), `Playground Anthropic request must carry cache_control: ${bodies[0]}`)

        const ag = sse(
          await post(`${base}/chats?answers=1`, {
            input: { text: "Stamp the card please." },
            settings: { mode: "agent" },
          }),
        )
        agentConv = (await ag.until("created")).conversation
        await ag.until("ask")
        assert.equal(bodies.length, 2)
        assert.ok(hasCacheControl(bodies[1]), `Agent step 0 Anthropic request must carry cache_control: ${bodies[1]}`)
        await ag.close()
      })
    } finally {
      await Effect.runPromise(firstLib.close)
      firstData.close()
    }

    // 2. Cold restart + resume?answers=1 -> Step 1 must retain zoneBounds and emit cache_control breakpoints!
    assert.ok(agentConv !== undefined)
    const secondData = open(file)
    const secondLib = library({ data: secondData, chatOps: ops, model: () => makeModel() })
    try {
      await withServer(secondLib, async (base) => {
        const view = (await (await fetch(`${base}/chats/${agentConv}`)).json()) as ChatView
        const [pending] = view.resumable ?? []
        assert.ok(pending)
        const resumed = sse(
          await post(`${base}/chats/${agentConv}/resume?answers=1`, {
            runId: pending.runId,
            ask: pending.ask,
            kind: "approval",
            approve: true,
          }),
        )
        await resumed.rest()
        assert.equal(bodies.length, 3)
        assert.ok(
          hasCacheControl(bodies[2]),
          `Agent step after cold resume must still carry cache_control breakpoints: ${bodies[2]}`,
        )
      })
    } finally {
      await Effect.runPromise(secondLib.close)
      secondData.close()
    }
  }))

test("/chats Playground & Agent on Gemini never send cache_control mode off", () =>
  withTempDir("chat-cache-gem-", async (dir) => {
    const file = join(dir, "t.db")
    const bodies: string[] = []
    const makeModel = (): Model => {
      const conn: Connection = {
        id: "gem",
        format: "gemini",
        endpoint: { url: "https://gen.example", resolution: "format-default" },
        credential: { type: "api_key", key: "k" },
        model: "gemini-2.5-flash",
      }
      return bind(conn, {
        fetch: async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
          const body = typeof init?.body === "string" ? init.body : ""
          if (isTitleRequest(body)) return geminiReply(url, "Auto title")
          bodies.push(body)
          return geminiReply(url, "Gemini reply.")
        },
      })
    }
    const data = open(file)
    const lib = library({ data, chatOps: ops, model: () => makeModel() })
    try {
      await withServer(lib, async (base) => {
        await sse(
          await post(`${base}/chats?answers=1`, {
            input: { text: "Hello Gemini playground" },
            settings: { systemPrompt: "System text." },
          }),
        ).rest()
        await sse(
          await post(`${base}/chats?answers=1`, {
            input: { text: "Hello Gemini agent" },
            settings: { mode: "agent" },
          }),
        ).rest()
        assert.equal(bodies.length, 2)
        for (const body of bodies) {
          assert.ok(!body.includes('"cache_control"'), `Gemini request must never send cache_control: ${body}`)
          assert.ok(!body.includes('"mode":"off"'), `Gemini request must never disable implicit caching: ${body}`)
        }
      })
    } finally {
      await Effect.runPromise(lib.close)
      data.close()
    }
  }))
