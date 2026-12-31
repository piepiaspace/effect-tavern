// The free chats' observing (library-chat-observations.ts) over a real listener: beside the conversation in both modes,
// one at a time, silent with no model or a failing one, held to the branch it read, and gone with its chat. A run waiting
// for an answer keeps the request it left with, a restart in between included.
import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "vite-plus/test"
import { Effect } from "effect"
import { fake, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import type { ChatView } from "@effect-tavern/runtime/src/api-chats.ts"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { ModelId, ProviderId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { call, observing, post, sse, titling } from "./chat-driver.ts"
import { withServer, withTempDir } from "./helpers.ts"

const LONG = "雪".repeat(14_000) // 17,500 tokens: one turn is enough to observe
const said = (o: FakeCall) => o.prompt.map(fakeText).join("\n")
const answer = (observation: string): FakeReply => ({ text: JSON.stringify({ observation }) })

const host = (
  script: (o: FakeCall, n: number) => FakeReply,
  observe: (o: FakeCall, n: number) => FakeReply | Promise<FakeReply>,
  file = ":memory:",
) => {
  const turns: FakeCall[] = []
  const observes: FakeCall[] = []
  const data = open(file)
  const model = fake((o) =>
    titling(o) ? { text: "" } : observing(o) ? observe(o, observes.push(o) - 1) : script(o, turns.push(o) - 1),
  )
  return { data, lib: library({ data, model: () => model }), turns, observes }
}
const begin = async (base: string, text: string, settings: object = {}) => {
  const run = sse(await post(`${base}/chats`, { input: { text }, settings }))
  const { conversation } = await run.until("created")
  await run.rest()
  return conversation
}
const command = async (base: string, id: StoryId, body: object) =>
  sse(await post(`${base}/chats/${id}/commands`, body)).rest()
const send = (base: string, id: StoryId, text: string, more: object = {}) =>
  command(base, id, { kind: "send", input: { text }, ...more })
const view = async (base: string, id: StoryId) => (await (await fetch(`${base}/chats/${id}`)).json()) as ChatView
const until = async <T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> => {
  for (let i = 0; i < 200; i++) {
    const found = await read()
    if (found) return found
    await new Promise((r) => setTimeout(r, 5))
  }
  return assert.fail("it never came")
}
const observed = (base: string, id: StoryId, node: number) =>
  until(async () => (await view(base, id)).nodes.find((n) => n.id === node)?.observation)

test("either mode is observed beside the conversation, and the next line past the window is told", async () => {
  for (const mode of ["playground", "agent"] as const) {
    const { lib, data, turns, observes } = host(
      () => ({ text: "好的", reasoning: "SECRET THOUGHT" }),
      () => answer("用户想写一座灯塔。"),
    )
    await withServer(lib, async (base) => {
      const id = await begin(base, `灯塔 ${LONG}`, { mode, window: { ceiling: 4_000 } })
      const { updated } = (await view(base, id)).chat
      assert.deepEqual(await observed(base, id, 0), { text: "用户想写一座灯塔。", nodeIds: [0] }, mode)
      assert.equal((await view(base, id)).chat.updated, updated, "its place in the list stays")
      await send(base, id, "继续")
      assert.match(said(turns[1]), /<observations>[^]*用户想写一座灯塔。/)
      assert.doesNotMatch(said(turns[1]), /雪雪/)
      assert.equal(observes.length, 1)
      assert.doesNotMatch(said(observes[0]), /SECRET THOUGHT/)
      assert.equal(data.chatCalls(id).get((await view(base, id)).nodes[0].id).length, 1, "off the trace")
    })
  }
})

test("with no model for it the conversation goes on in silence, and one set later catches up on the next line", async () => {
  const bodies: Record<string, unknown>[] = []
  const relay = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as Record<string, unknown>
      bodies.push(body)
      const base = { id: "c", created: 0, model: body.model }
      if (!body.stream)
        return Response.json({
          ...base,
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: answer("记下了。").text }, finish_reason: "stop" },
          ],
        })
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      return new Response(chunk({ role: "assistant", content: "好" }, null) + chunk({}, "stop") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  try {
    const lib = library({ data: open(":memory:") })
    const provider = ProviderId.make("relay")
    const { id: secret } = lib.secrets.add({ name: "relay", value: "mock-relay-key" })
    lib.providers.put({
      secret,
      id: provider,
      name: "Relay",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: relay.url.origin } },
      models: [{ id: ModelId.make("big") }, { id: ModelId.make("small") }],
    })
    const pair = (id: string) => ({ provider, model: ModelId.make(id) })
    // the Author's model is not borrowed
    lib.agents.set("builtin:author", { works: { chat: { model: pair("big") } } })
    await withServer(lib, async (base) => {
      const id = await begin(base, LONG, { mode: "agent", window: { ceiling: 128_000 } })
      await send(base, id, "继续")
      assert.equal(bodies.length, 2)
      assert.ok((await view(base, id)).nodes.every((n) => n.status === "generated" && !n.observation))
      lib.agents.set("builtin:sweep", { works: { observe: { model: pair("small") } } })
      await send(base, id, "再来")
      assert.equal((await observed(base, id, 2)).text, "记下了。")
      const observe = bodies.filter((b) => b.model === "small")
      assert.equal(observe.length, 1)
      assert.equal(observe[0].reasoning_effort, undefined)
    })
  } finally {
    await relay.stop(true)
  }
})

test("a failing model costs one try until much more is said, and the conversation nothing", async () => {
  const { lib, observes } = host(
    () => ({ text: "好的" }),
    (_o, n) => (n === 0 ? { text: "not json" } : answer("成了。")),
  )
  await withServer(lib, async (base) => {
    const id = await begin(base, LONG, { window: { ceiling: 128_000 } })
    await until(() => observes[0])
    await send(base, id, "继续")
    await send(base, id, "继续")
    assert.equal(observes.length, 1)
    await send(base, id, "雨".repeat(7_000))
    assert.deepEqual((await observed(base, id, 3)).nodeIds, [0, 1, 2, 3])
    assert.equal(observes.length, 2)
  })
})

test("a turn landing meanwhile waits its turn; a fork made before the answer learns nothing of the other branch", async () => {
  const hold = Promise.withResolvers<void>()
  const { lib, turns, observes } = host(
    () => ({ text: "好的" }),
    async (_o, n) => (n === 0 ? (await hold.promise, answer("交出了钥匙。")) : answer(`第 ${n} 段。`)),
  )
  await withServer(lib, async (base) => {
    const id = await begin(base, "开场", { window: { ceiling: 4_000 } })
    await send(base, id, `交出钥匙 ${LONG}`)
    await until(() => observes[0])
    // the conversation goes on, twice, while the first is held: a longer line on this branch, then one on another
    await send(base, id, `后来 FUTURE ${LONG}`)
    await command(base, id, { kind: "edit", node: 1, input: { text: `没有交出 ${LONG}` } })
    assert.equal(observes.length, 1, "one at a time")
    assert.doesNotMatch(said(observes[0]), /FUTURE/)
    hold.resolve()
    assert.deepEqual(await observed(base, id, 1), { text: "交出了钥匙。", nodeIds: [0, 1] })
    // then the branch that landed last, by its own turns alone
    assert.deepEqual((await observed(base, id, 3)).nodeIds, [0, 3])
    assert.equal(observes.length, 2)
    assert.doesNotMatch(said(observes[1]), /交出了钥匙|FUTURE|交出钥匙/)
    await send(base, id, "继续")
    assert.match(said(turns.at(-1)!), /第 1 段。/)
    assert.doesNotMatch(said(turns.at(-1)!), /交出了钥匙/)
    // and the first branch still has its own
    await send(base, id, "回来", { parent: 2 })
    assert.match(said(turns.at(-1)!), /交出了钥匙。/)
  })
})

test("a chat deleted, or a library closed, ends its observing with nothing written", async () => {
  const hold = Promise.withResolvers<void>()
  const { lib, data, observes } = host(
    () => ({ text: "好的" }),
    async () => (await hold.promise, answer("晚了。")),
  )
  const nodes: ChatTurn[] = []
  await withServer(lib, async (base) => {
    const gone = await begin(base, LONG, { window: { ceiling: 128_000 } })
    const kept = await begin(base, LONG, { window: { ceiling: 128_000 } })
    await until(() => observes[1])
    assert.equal((await fetch(`${base}/chats/${gone}`, { method: "DELETE" })).status, 200)
    await Effect.runPromise(lib.close)
    hold.resolve()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(data.chats.get(gone), undefined)
    nodes.push(...data.chatStore(kept).read()!.nodes)
  })
  assert.deepEqual(
    nodes.map((n) => n.observation),
    [undefined],
  )
  data.close()
})

const ask = { items: [{ id: "b", question: "Which?", options: [{ id: "yes", label: "Yes" }] }] }

test("a run waiting for an answer goes on over the request it left with, whatever was observed since, restarted or not", async () => {
  for (const restart of [false, true])
    await withTempDir("chat-observe-ask-", async (dir) => {
      const file = join(dir, "t.db")
      const hold = Promise.withResolvers<void>()
      const observe = async () => (await hold.promise, answer("LATE RECORD"))
      const first = host((_o, n) => (n === 1 ? call("ask_user", ask, "slot") : { text: "好的" }), observe, file)
      let next = first
      let id!: StoryId
      const answered = async (base: string) => {
        const { resumable } = await view(base, id)
        const [open] = resumable ?? []
        assert.ok(open)
        await sse(
          await post(`${base}/chats/${id}/resume?answers=1`, {
            runId: open.runId,
            ask: open.ask,
            kind: "choice",
            answers: { b: { selected: ["yes"] } },
          }),
        ).rest()
      }
      try {
        await withServer(first.lib, async (base) => {
          id = await begin(base, LONG, { mode: "agent", window: { ceiling: 4_000 } })
          const waiting = sse(
            await post(`${base}/chats/${id}/commands?answers=1`, { kind: "send", input: { text: "问我" } }),
          )
          const { runId, ask: slot } = await waiting.until("ask")
          hold.resolve()
          assert.equal((await observed(base, id, 0)).text, "LATE RECORD")
          assert.equal((await view(base, id)).nodes[1].status, "suspended")
          if (restart) return waiting.close()
          const body = { runId, ask: slot, kind: "choice", answers: { b: { selected: ["yes"] } } }
          assert.deepEqual(await (await post(`${base}/chats/${id}/answers`, body)).json(), { answered: true })
          await waiting.rest()
        })
        if (restart) {
          await Effect.runPromise(first.lib.close)
          first.data.close()
          next = host(() => ({ text: "好的" }), observe, file)
          await withServer(next.lib, answered)
        }
        const turns = restart ? [...first.turns, ...next.turns] : first.turns
        await withServer(next.lib, async (base) => {
          assert.equal((await view(base, id)).nodes[1].status, "generated")
          assert.deepEqual(
            turns[2].prompt.slice(0, turns[1].prompt.length).map(fakeText),
            turns[1].prompt.map(fakeText),
          )
          assert.doesNotMatch(said(turns[2]), /LATE RECORD/)
          await send(base, id, "继续")
          assert.match(said((restart ? next.turns : first.turns).at(-1)!), /LATE RECORD/)
        })
      } finally {
        await Effect.runPromise(next.lib.close)
        next.data.close()
      }
    })
})

test("P0-4: without a finite window ceiling Sweep does not pre-record; enabling a finite ceiling via PATCH triggers observation", async () => {
  const { lib, observes } = host(
    () => ({ text: "好的" }),
    () => answer("补齐的纪要。"),
  )
  await withServer(lib, async (base) => {
    const id = await begin(base, LONG, { mode: "playground" })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(observes.length, 0, "must not burn Sweep calls when window.ceiling is unset")

    const res = await fetch(`${base}/chats/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: { window: { ceiling: 4_000 } } }),
    })
    assert.equal(res.status, 200)
    assert.deepEqual(await observed(base, id, 0), { text: "补齐的纪要。", nodeIds: [0] })
    assert.equal(observes.length, 1)
  })
})
