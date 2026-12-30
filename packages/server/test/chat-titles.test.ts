import { test } from "vite-plus/test"
// The free chats' titles (library-chat-titles.ts) over a real listener: asked of the Sweep model beside the first
// turn that lands, off the trace and without moving the conversation in its list; one request whoever asks; a name the
// player gives while it runs stands; made again on asking; none is a silent null.
import assert from "node:assert/strict"
import { fake, minEffort, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import type { ChatTitled } from "@effect-tavern/runtime/src/api-chats.ts"
import { cleanTitle, TITLE_TASK } from "@effect-tavern/runtime/src/chat-title.ts"
import { ModelId, ProviderId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { ChatRow } from "@effect-tavern/runtime/src/library.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { call, post, sse, titling } from "./chat-driver.ts"
import { withServer } from "./helpers.ts"

/** A library whose turns answer 好的 and whose titles are `title`'s; every title request kept. */
const chats = (title: (n: number) => FakeReply | Promise<FakeReply>) => {
  const asked: FakeCall[] = []
  const model = fake((o) => (titling(o) ? title(asked.push(o)) : { text: "好的" }))
  const data = open(":memory:")
  return { asked, data, lib: library({ data, model: () => model }) }
}
/** A conversation opened by its first line, its turn over. */
const begun = async (base: string, text = "帮我写一座灯塔") => {
  const run = sse(await post(`${base}/chats`, { input: { text } }))
  const { conversation } = await run.until("created")
  await run.rest()
  return conversation
}
const rowOf = async (base: string, id: StoryId) =>
  ((await (await fetch(`${base}/chats`)).json()) as ChatRow[]).find((r) => r.id === id)!
const ask = async (base: string, id: StoryId, body: { auto?: boolean }) => {
  const res = await post(`${base}/chats/${id}/title`, body)
  assert.equal(res.status, 200)
  return ((await res.json()) as ChatTitled).title
}

test("the Sweep model titles a conversation after its first turn, untraced, its place in the list unmoved", async () => {
  const bodies: Record<string, unknown>[] = []
  const relay = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as Record<string, unknown>
      bodies.push(body)
      const content = body.model === "small" ? "《灯塔的写法》" : "好的，先写灯。"
      const base = { id: "c", created: 0, model: body.model }
      if (!body.stream)
        return Response.json({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        })
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      return new Response(chunk({ role: "assistant", content }, null) + chunk({}, "stop") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  try {
    const data = open(":memory:")
    const lib = library({ data })
    const { id: secret } = lib.secrets.add({ name: "relay", value: "mock-relay-key" })
    lib.providers.put({
      secret,
      id: ProviderId.make("relay"),
      name: "Relay",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: relay.url.origin } },
      models: [{ id: ModelId.make("big") }, { id: ModelId.make("small") }],
    })
    const pair = (id: string) => ({ provider: ProviderId.make("relay"), model: ModelId.make(id) })
    const settings = { model: pair("big") }
    lib.agents.set("builtin:sweep", { works: { title: { model: pair("small") } } })
    await withServer(lib, async (base) => {
      const run = sse(await post(`${base}/chats`, { input: { text: "帮我写一座灯塔" }, settings }))
      const { conversation: id } = await run.until("created")
      const synced = (await run.rest()).find((f) => f.kind === "synced")
      assert.equal(await ask(base, id, { auto: true }), "灯塔的写法")
      const row = await rowOf(base, id)
      assert.equal(row.title, "灯塔的写法")
      assert.equal(row.updated, synced?.chat.updated)
      assert.deepEqual(new Set(bodies.map((b) => b.model)), new Set(["big", "small"]))
      const titleBody = bodies.find((b) => b.model === "small")!
      assert.ok(JSON.stringify(titleBody).includes(JSON.stringify(TITLE_TASK).slice(1, -1)))
      assert.equal(titleBody.tools, undefined)
      assert.equal(titleBody.reasoning_effort, undefined)
      assert.equal(data.chatCalls(id).get(run.seen.find((f) => f.kind === "change")!.node!.id).length, 1)
      // it has one now: asking again asks no model
      assert.equal(await ask(base, id, { auto: true }), "灯塔的写法")
      assert.equal(bodies.length, 2)

      const title = { model: pair("small") }
      lib.agents.set("builtin:sweep", { works: { title: { ...title, effort: "high" }, motifs: { effort: "low" } } })
      assert.equal(await ask(base, id, {}), "灯塔的写法")
      lib.agents.set("builtin:sweep", { works: { title } })
      assert.equal(await ask(base, id, {}), "灯塔的写法")
      assert.deepEqual(
        bodies.slice(2).map((body) => [body.model, body.reasoning_effort]),
        [
          ["small", "high"],
          ["small", undefined],
        ],
      )
    })
  } finally {
    await relay.stop(true)
  }
})

test("whoever asks while a title is on its way gets that one", async () => {
  const held = Promise.withResolvers<void>()
  const { lib, asked } = chats(async () => (await held.promise, { text: "灯塔" }))
  await withServer(lib, async (base) => {
    const id = await begun(base)
    const both = Promise.all([ask(base, id, { auto: true }), ask(base, id, { auto: true })])
    held.resolve()
    assert.deepEqual(await both, ["灯塔", "灯塔"])
    assert.equal(asked.length, 1)
  })
})

test("a name the player gives while a title is on its way stands, asked for by itself or by hand", async () => {
  let held = Promise.withResolvers<void>()
  const { lib } = chats(async (n) => (await held.promise, { text: `模型的名字 ${n}` }))
  await withServer(lib, async (base) => {
    const id = await begun(base)
    for (const [auto, name] of [
      [true, "我的灯塔"],
      [false, "另一座"],
    ] as const) {
      const late = ask(base, id, auto ? { auto } : {})
      await rowOf(base, id) // the request is in before the rename
      assert.equal((await post(`${base}/chats/${id}`, { title: name }, "PATCH")).status, 200)
      held.resolve()
      assert.equal(await late, name)
      assert.equal((await rowOf(base, id)).title, name)
      held = Promise.withResolvers<void>()
    }
  })
})

test("asked by hand a title is made again over the one it has, the conversation's time unmoved", async () => {
  const { lib, asked } = chats((n) => ({ text: `第 ${n} 个名字` }))
  await withServer(lib, async (base) => {
    const id = await begun(base)
    assert.equal(await ask(base, id, { auto: true }), "第 1 个名字")
    const { updated } = await rowOf(base, id)
    assert.equal(await ask(base, id, {}), "第 2 个名字")
    assert.equal((await post(`${base}/chats/${id}`, { title: "我起的" }, "PATCH")).status, 200)
    assert.equal(await ask(base, id, {}), "第 3 个名字")
    const row = await rowOf(base, id)
    assert.deepEqual([row.title, row.updated], ["第 3 个名字", updated])
    assert.equal(asked.length, 3)
    assert.equal((await post(`${base}/chats/${id + 99}/title`, {})).status, 404)
  })
})

test("the first title runs concurrently with the main model without waiting for its reply", async () => {
  const holdMain = Promise.withResolvers<void>()
  const asked: FakeCall[] = []
  const model = fake(async (o) => {
    if (titling(o)) {
      asked.push(o)
      return { text: "灯塔构思" }
    }
    await holdMain.promise
    return { text: "好的，慢慢写。" }
  })
  const lib = library({ data: open(":memory:"), model: () => model })
  await withServer(lib, async (base) => {
    const run = sse(await post(`${base}/chats`, { input: { text: "帮我构思一座灯塔" } }))
    const { conversation: id } = await run.until("created")
    // Main model is still blocked; the title lands from the first user prompt alone.
    assert.equal(await ask(base, id, { auto: true }), "灯塔构思")
    assert.equal((await rowOf(base, id)).title, "灯塔构思")
    assert.equal(asked.length, 1)
    const prompt = JSON.stringify(asked[0].prompt.at(-1))
    assert.match(prompt, /帮我构思一座灯塔/)
    assert.doesNotMatch(prompt, /<assistant>/)
    holdMain.resolve()
    await run.rest()
    // Settling the turn does not ask again once the concurrent title landed.
    assert.equal(asked.length, 1)
  })
})

test("minEffort disables thinking on native protocols and steps down only explicit effort on openai-compatible", () => {
  assert.equal(minEffort({ format: "anthropic" }), "off")
  assert.equal(minEffort({ format: "anthropic", effort: "high" }), "off")
  assert.equal(minEffort({ format: "gemini" }), "off")
  assert.equal(minEffort({ format: "gemini", effort: "high" }), "off")
  assert.equal(minEffort({ format: "openai-compatible" }), undefined)
  assert.equal(minEffort({ format: "openai-compatible", effort: "off" }), undefined)
  assert.equal(minEffort({ format: "openai-compatible", effort: "high" }), "low")
})

test("a model that gives no title retries once after the turn settles, then waits until the next turn", async () => {
  const { lib, asked } = chats((n) => ({ text: n <= 4 ? "“ ”" : "灯塔" }))
  await withServer(lib, async (base) => {
    const id = await begun(base)
    assert.equal(await ask(base, id, { auto: true }), null)
    assert.equal(await ask(base, id, { auto: true }), null) // the settled turn is not asked about again
    assert.equal(asked.length, 4) // 2 attempts on pending open + 2 attempts on settled fallback
    await sse(await post(`${base}/chats/${id}/commands`, { kind: "send", input: { text: "继续" } })).rest()
    assert.equal(await ask(base, id, { auto: true }), "灯塔")
  })
})

test("a conversation deleted takes its in-flight title request with it", async () => {
  const held = Promise.withResolvers<void>()
  const model = fake(async (o) => {
    if (titling(o)) {
      await held.promise
      return { text: "晚到的名字" }
    }
    return { text: "好的" }
  })
  const lib = library({ data: open(":memory:"), model: () => model })
  await withServer(lib, async (base) => {
    const gone = await begun(base)
    const late = ask(base, gone, { auto: true })
    await rowOf(base, gone)
    assert.equal((await fetch(`${base}/chats/${gone}`, { method: "DELETE" })).status, 200)
    assert.equal(await late, null)
    const next = await begun(base, "新问题")
    assert.equal((await rowOf(base, next)).title, null)
    held.resolve()
    assert.equal(await ask(base, next, { auto: true }), "晚到的名字")
  })
})

test("a manual retitle reads what was said and the tools used, and an answer becomes a title or nothing", async () => {
  const asked: FakeCall[] = []
  let step = 0
  const model = fake((o) => {
    if (titling(o)) return (asked.push(o), { text: "配置" })
    return step++ === 0 ? call("config_read", {}, "read") : { text: "读完了。" + "长".repeat(900) }
  })
  await withServer(library({ data: open(":memory:"), model: () => model }), async (base) => {
    const id = await begun(base, "看看配置")
    await ask(base, id, { auto: true })
    await ask(base, id, {})
    const said = JSON.stringify(asked.at(-1)!.prompt.at(-1))
    assert.match(said, /看看配置/)
    assert.match(said, /\[tools: config_read\]/)
    assert.ok(!said.includes("长".repeat(501)), "each side is cut short")
  })
  for (const [raw, title] of [
    ["灯塔的写法", "灯塔的写法"],
    ["\n标题：「灯塔的写法」。\n说明", "灯塔的写法"],
    ["# **Lighthouse notes**", "Lighthouse notes"],
    ['"Title: Lighthouse notes."', "Lighthouse notes"],
    ["《甲》与《乙》", "《甲》与《乙》"],
    ["Wait...", "Wait..."],
    ["新对话", null],
    ["Untitled", null],
    ["……", null],
    ["  ", null],
  ] as const)
    assert.equal(cleanTitle(raw), title, raw)
  assert.equal(cleanTitle("灯".repeat(80))?.length, 60)
})
