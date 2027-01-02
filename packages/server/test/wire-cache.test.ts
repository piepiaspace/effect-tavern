// Prompt caching end to end (#348 Cut 4): real ai-sdk providers behind a fetch double, a story played through a library,
// and every request body read for what its cache says. The double answers each stage in its vendor's own format.
import {
  bind,
  fakeText,
  type CacheMode,
  type Connection,
  type FakeCall,
  type FakeReply,
  type Model,
} from "@effect-tavern/provider"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { DREAM } from "@effect-tavern/runtime/src/context-engine/prompts.ts"
import { HatId, NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { Effect } from "effect"
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { full, recordingPlayer as player } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { prepareBunSandbox } from "../src/sandbox-host.ts"
import { shelf } from "../src/shelf.ts"
import { collect } from "./helpers.ts"
import { onWorks } from "@effect-tavern/runtime/support/wearing.ts"

const LONG = "雾港的夜里，她数着出口。".repeat(1400)
const PROSE = "他的手指慢慢松开。" + LONG
type Answer = { text: string; toolCalls?: { name: string; input: unknown }[] }
const answerFor = (o: FakeCall): Answer => {
  const last = fakeText(o.prompt.at(-1)!)
  const doc = readStage(o)
  const notes = { notes: [{ key: "地点/雾港", summary: "a port", body: "It floods.", turnRefs: [1] }] }
  if (doc.tools.includes("commit") && doc.phase === "direct") {
    // a note the story keeps already is read whole before it is rewritten (dream.ts `planDream`), as a model told so does
    const kept = o.prompt.some((m) => /^地点\/雾港 — /m.test(fakeText(m)))
    const readKeptNote = o.prompt.some((m) => m.role === "tool")
    if (kept && !readKeptNote)
      return {
        text: "",
        toolCalls: [{ name: "notes_read", input: { keys: ["地点/雾港"] } }],
      }
    return { text: "", toolCalls: [{ name: "commit", input: notes }] }
  }
  if (last.endsWith(DREAM)) return { text: JSON.stringify(notes) }
  if (doc.phase === "narrate") return { text: PROSE }
  if (doc.phase === "polish")
    return { text: JSON.stringify(Object.fromEntries(doc.targets.map(([id]) => [id, "他停住。"]))) }
  if (doc.phase === "direct" && Object.hasOwn(doc.schemas ?? {}, "motifs"))
    return { text: JSON.stringify({ motifs: ["fog"] }) }
  const r: FakeReply = defaultAnswer(doc, { options: ["A", "B"] })
  return { text: r.text, ...(r.toolCalls && { toolCalls: r.toolCalls.map((t) => ({ name: t.name, input: t.input })) }) }
}

const sse = (chunks: string[]) =>
  new Response(chunks.join(""), { status: 200, headers: { "content-type": "text/event-stream" } })
const json = (v: unknown) =>
  new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } })
let ids = 0
const respond = (format: Connection["format"], url: string, body: any, a: Answer): Response => {
  const id = () => `call_${ids++}`
  const jsonTool = format === "anthropic" && Array.isArray(body.tools) && body.tools.some((t: any) => t.name === "json")
  const calls = a.toolCalls ?? (jsonTool && !a.toolCalls ? [{ name: "json", input: JSON.parse(a.text) }] : [])
  const text = jsonTool ? "" : a.text
  if (format === "anthropic") {
    const content = [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...calls.map((c) => ({ type: "tool_use" as const, id: id(), name: c.name, input: c.input })),
    ]
    const stop = calls.length ? "tool_use" : "end_turn"
    if (!body.stream)
      return json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: body.model,
        content,
        stop_reason: stop,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    const ev = (t: string, d: unknown) => `event: ${t}\ndata: ${JSON.stringify(d)}\n\n`
    return sse([
      ev("message_start", {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      }),
      // a streamed answer carries its calls as the vendor streams them: a tool_use block, its input in JSON deltas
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
        usage: { output_tokens: 1 },
      }),
      ev("message_stop", { type: "message_stop" }),
    ])
  }
  if (format === "gemini") {
    const parts = [
      ...(text ? [{ text }] : []),
      ...calls.map((c) => ({ functionCall: { id: id(), name: c.name, args: c.input } })),
    ]
    const res = {
      candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    }
    return url.includes("streamGenerateContent") ? sse([`data: ${JSON.stringify(res)}\n\n`]) : json(res)
  }
  const tool_calls = calls.map((c) => ({
    id: id(),
    type: "function",
    function: { name: c.name, arguments: JSON.stringify(c.input) },
  }))
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  const finish = calls.length ? "tool_calls" : "stop"
  if (!body.stream)
    return json({
      id: "c1",
      object: "chat.completion",
      created: 0,
      model: body.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text || null, ...(tool_calls.length && { tool_calls }) },
          finish_reason: finish,
        },
      ],
      usage,
    })
  const chunk = (delta: unknown, finish_reason: string | null, extra = {}) =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`
  return sse([
    chunk({ role: "assistant", content: text }, null),
    ...tool_calls.map((c, index) => chunk({ tool_calls: [{ index, ...c }] }, null)),
    chunk({}, finish, { usage }),
    "data: [DONE]\n\n",
  ])
}

const formats = ["anthropic", "gemini", "openai-compatible"] as const
const settings = [undefined, "5m", "1h", "off"] as const
const models = { anthropic: "claude-haiku-4-5", gemini: "gemini-2.5-flash", "openai-compatible": "gpt-5" }

const WRAP = HatId.make("wrap")
const REVIEW = HatId.make("review")
const review = { head: [{ role: "system" as const, text: "Review head." }] }
const hats = [
  {
    id: WRAP,
    name: "Wrap",
    deliver: "tool" as const,
    toolChoice: "auto" as const,
    wrap: true,
    narrate: { lead: [{ role: "system" as const, text: "Lead." }], tail: [{ role: "user" as const, text: "Go." }] },
    review,
  },
  { id: REVIEW, name: "Review", review },
]

const scenario = async (
  format: (typeof formats)[number],
  cache: (typeof settings)[number],
  variant: "sandbox" | "hats",
) => {
  const captured: { phase: string; body: string }[] = []
  const conn: Connection = {
    id: "c",
    format,
    endpoint: {
      url:
        format === "anthropic"
          ? "https://api.example"
          : format === "gemini"
            ? "https://gen.example"
            : "https://oai.example",
      resolution: "format-default",
    },
    credential: { type: "api_key", key: "k" },
    model: models[format],
    ...(cache && { cache }),
  }
  const model = (phase: string, onExchange?: any): Model => {
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init?.headers)
      const a = JSON.parse(Buffer.from(headers.get("x-test-answer")!, "base64").toString("utf8")) as Answer
      const body = init?.body as string
      captured.push({ phase, body })
      return respond(format, url, JSON.parse(body), a)
    }
    const real = bind(conn, { onExchange, fetch })
    const sdk = real.model as any
    const tag = (o: any) => ({
      ...o,
      headers: { ...o.headers, "x-test-answer": Buffer.from(JSON.stringify(answerFor(o)), "utf8").toString("base64") },
    })
    const wrapped = Object.assign(Object.create(sdk), {
      doGenerate: (o: any) => sdk.doGenerate(tag(o)),
      doStream: (o: any) => sdk.doStream(tag(o)),
    })
    return { ...real, model: wrapped }
  }
  const data = open(":memory:")
  shelf(data).install(
    { ...full, pipeline: { ...full.pipeline, dream: true, lookup: true, record: true } },
    { via: "file" },
    { replace: true },
  )
  data.packs.put(player.pack!)
  data.agents.write("builtin:narrator", onWorks("builtin:narrator", { hat: variant === "hats" ? WRAP : REVIEW }))
  data.agents.write("builtin:sweep", { works: { motifs: { hat: REVIEW } } })
  data.agents.write("builtin:worldkeeper", {
    ...onWorks("builtin:worldkeeper", { hat: REVIEW }),
    packs: { memory: variant === "sandbox", recall: variant === "sandbox" },
  })
  for (const h of hats) data.hats.put(h)
  const sandbox = variant === "sandbox" ? await prepareBunSandbox() : undefined
  const lib = library({ data, model: model as any, ...(sandbox && { runCodeModeEffect: sandbox.runCodeModeEffect }) })
  try {
    const story = lib.stories.create(full.id)
    await collect(lib.submit(story, { kind: "greet" }))
    // more notes than a dream can be shown whole: with tools it loops, and reads what it needs
    if (sandbox)
      for (const n of [1, 2, 3])
        await collect(
          lib.submit(story, {
            kind: "setNote",
            node: NodeId.make(0),
            key: `账本/${n}`,
            summary: "a ledger",
            body: "x".repeat(12_000),
          }),
        )
    for (const text of ["Wait.", "Go on.", "Look around."]) {
      await collect(lib.submit(story, { kind: "advance", input: { text } }))
      await Effect.runPromise(lib.drain)
    }
    return { captured, calls: Object.values(data.calls(story).list()).flat() }
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
}

/** A body's cache as the vendor reads it: Anthropic's breakpoints (`5m` / `1h`), Gemini's `off`, or `-`. */
const cacheIn = (body: string) => {
  const marks = [...body.matchAll(/"cache_control":(\{[^}]*\})/g)].map(
    ([, m]) => JSON.parse(m) as { ttl?: string; mode?: string },
  )
  return marks.map((m) => m.mode ?? m.ttl ?? "5m").join(" ") || "-"
}
/** A loop's step after its first: the body carries the results of the step before, in its vendor's form. */
const laterStep = (body: string) => /"tool_result"|"functionResponse"|"role":"tool"/.test(body)
/** Which call a body is, by its phase and what it asks. */
const kindOf = (c: { phase: string; body: string }) => {
  // The starter pack's options product shares the record phase but has its own one-shot contract.
  if (c.phase === "record" && c.body.includes('"options"')) return "product"
  if (c.phase !== "direct") return c.phase
  if (c.body.includes("code_run")) return "dream-loop"
  if (c.body.includes('"motifs"')) return "motifs"
  return "dream"
}

// What each call sends, per vendor and the connection's setting: the turn's stages are a session (the head takes the
// connection's TTL, the history the short one), dreams use a burst, products and motifs write nothing; a
// wrapped narrate writes nothing; the connection's "off" beats everything; OpenAI-compatible caches on its own. A tool
// loop's step marks its own end, and after the first the end of the step before (provider tool-loop.ts).
const expected = (
  format: Format,
  setting: CacheMode | undefined,
  variant: "sandbox" | "hats",
  c: { phase: string; body: string },
): string => {
  const kind = kindOf(c)
  const none = kind === "motifs" || kind === "product" || (variant === "hats" && kind === "narrate")
  if (format === "openai-compatible") return "-"
  if (format === "gemini") return setting === "off" || none ? "off" : "-"
  if (setting === "off" || none) return "-"
  const head = setting === "1h" && kind !== "dream-loop" && kind !== "dream" ? "1h" : "5m"
  if (c.body.includes("code_run") || c.body.includes("state_validate"))
    return laterStep(c.body) ? `${head} 5m 5m` : `${head} 5m`
  return kind === "narrate" ? `${head} 5m` : head
}

test(
  "each call's cache on the wire, and in what the Inspector files, follows its cadence and the connection",
  { timeout: 120_000 },
  async () => {
    for (const variant of ["sandbox", "hats"] as const)
      for (const format of formats)
        for (const setting of settings) {
          ids = 0
          const label = `${variant} ${format} ${setting ?? "unset"}`
          const { captured, calls } = await scenario(format, setting, variant)
          const kinds = new Set(captured.map(kindOf))
          for (const k of [
            "lookup",
            "narrate",
            "polish",
            "record",
            "product",
            "motifs",
            variant === "sandbox" ? "dream-loop" : "dream",
          ])
            assert.ok(kinds.has(k), `${label}: no ${k} call`)
          // three dreams, each a request that commits; a dream over a kept note reads it first, one step more, in every
          // vendor's format: the loop ends on the commit it lands
          const dreams = captured.filter((c) => kindOf(c) === "dream" || kindOf(c) === "dream-loop")
          assert.equal(dreams.length, variant === "sandbox" ? 5 : 3, label)
          assert.ok(!captured.some((c) => c.body.includes("invalid_commit")), `${label}: a commit refused`)
          for (const c of captured)
            assert.equal(cacheIn(c.body), expected(format, setting, variant, c), `${label} ${kindOf(c)}`)
          // every call off stage wears the review head, in one request or a loop
          const ran = calls.filter((x) => x.phase !== "narrate")
          const agents = new Set(ran.filter((x) => x.execution === "agent").map((x) => x.task ?? x.phase))
          assert.deepEqual(
            [...agents].toSorted(),
            variant === "sandbox" ? ["dream", "lookup", "record"] : ["record"],
            label,
          )
          for (const c of ran)
            assert.ok(
              JSON.stringify(c.msgs).includes("Review head."),
              `${label} ${c.phase} ${c.task ?? ""} ${c.execution ?? "direct"}`,
            )
          // the Inspector's narrate: its messages and its trace carry the breakpoints the body does, and "off" when none
          const sent = captured.filter((c) => c.phase === "narrate").map((c) => cacheIn(c.body))
          const filed = calls.filter((c) => c.phase === "narrate")
          assert.equal(filed.length, sent.length, label)
          for (const [i, call] of filed.entries()) {
            const marks = call.msgs.flatMap((m) => {
              const cc = (m.providerOptions?.anthropic as { cacheControl?: { ttl?: string } } | undefined)?.cacheControl
              return cc ? [cc.ttl ?? "5m"] : []
            })
            const traced = (call.trace ?? []).flatMap((t) => (t.breakpoint ? [t.breakpoint.ttl] : []))
            const body = sent[i] === "-" || sent[i] === "off" ? [] : sent[i].split(" ")
            assert.deepEqual([marks, traced], [body, body], label)
            // the Inspector's "cache off": what the call wrote to no cache, whatever the vendor
            assert.equal(call.cache === "off", setting === "off" || variant === "hats", label)
          }
          // every other call files the messages its first request sent, breakpoints and all (a loop's later steps are
          // in its trace), and "off" when that request wrote no cache
          for (const phase of ["lookup", "polish", "record", "direct"]) {
            // (a dream's calls are filed by node, not in the order they were sent: compared as a set)
            const firsts = captured.filter((c) => c.phase === phase && !laterStep(c.body))
            const wrote = firsts
              .map((c) => {
                const sentAs = cacheIn(c.body)
                const off = setting === "off" || ["motifs", "product"].includes(kindOf(c))
                return `${sentAs === "off" ? "-" : sentAs}${off ? " (off)" : ""}`
              })
              .sort()
            const filedAs = calls
              .filter((c) => c.phase === phase && c.via !== "decision")
              .map((call) => {
                const marks = call.msgs.flatMap((m) => {
                  const cc = (m.providerOptions?.anthropic as { cacheControl?: { ttl?: string } } | undefined)
                    ?.cacheControl
                  return cc ? [cc.ttl ?? "5m"] : []
                })
                return `${marks.join(" ") || "-"}${call.cache === "off" ? " (off)" : ""}`
              })
              .sort()
            assert.deepEqual(filedAs, wrote, `${label} ${phase}`)
          }
        }
  },
)
