import { test } from "vite-plus/test"
// The free chats beside the stories (#352): an incident opened from a story's failed call (the evidence frozen into a
// grant only the host writes, the chat it binds reading the failed request's shape and the upstream's error, never a
// line of the story nor the connection's key) or from a chat's own failed turn, the chat list's search, star, rename, export, and a run refused for a
// protocol conflict before anything is written, all over a real listener.
import assert from "node:assert/strict"
import { fake, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import type { ChatView } from "@effect-tavern/runtime/src/api-chats.ts"
import type { ChatFrame } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { HatId, ModelId, ProviderId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { ChatRow } from "@effect-tavern/runtime/src/library.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { Effect, Stream } from "effect"
import { chat as storyCard } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { call, post, sse, titling } from "./chat-driver.ts"
import { parseSse, withServer } from "./helpers.ts"

const KEY = "mock-relay-key-7f3a"
const SECRET_LINE = "她把信藏在第三块砖后面"

const frames = async (res: Response) => parseSse<ChatFrame>(await res.text()).map((f) => f.data)
/** Every text a request carries, as the model reads it. */
const readable = (o: FakeCall) => JSON.stringify(o.prompt)

test("an incident from a story's failed call opens a chat bound to it, reading its shape and error, no prose, no key", async () => {
  const relay = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json(
        { error: { message: "invalid request: messages[3] role must alternate", code: "bad_turn" } },
        { status: 400 },
      ),
  })
  try {
    const target = { kind: "agent", id: "builtin:worldkeeper" }
    let chatting = false
    const asked: FakeCall[] = []
    const env = fake((o): FakeReply => {
      if (titling(o)) return { text: "" }
      if (!chatting) return defaultAnswer(readStage(o), { notes: "", options: [] })
      asked.push(o)
      if (asked.length === 1) return call("diagnostics_incident", {}, "incident")
      if (asked.length === 2) return call("config_read", { ids: [target.id] }, "read")
      if (asked.length === 3)
        return call(
          "config_propose",
          {
            target,
            set: [{ path: "/model" }],
            summary: "让世界维护者恢复默认连接",
          },
          "propose",
        )
      if (asked.length === 4) {
        const tool = o.prompt.at(-1)
        const part = tool?.role === "tool" && tool.content[0]
        assert.ok(part && part.type === "tool-result" && part.output.type === "text")
        return call("config_apply", JSON.parse(part.output.value).value.proposal, "apply")
      }
      return { text: "已恢复默认连接。" }
    })
    const lib = library({ data: open(":memory:"), model: () => env })
    const secret = lib.secrets.add({ name: "relay", value: KEY })
    lib.providers.put({
      id: ProviderId.make("relay"),
      name: "Relay",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: relay.url.origin } },
      secret: secret.id,
      models: [{ id: ModelId.make("some-model") }],
    })
    // Only Record uses the failing relay. The Author can diagnose it through the environment model.
    const before = { model: { provider: ProviderId.make("relay"), model: ModelId.make("some-model") } }
    lib.agents.set(target.id, before)
    lib.cards.install({ ...storyCard, pipeline: { theater: false } }, { via: "file" })
    const story = lib.stories.create(storyCard.id)
    await Effect.runPromise(
      Stream.runCollect(lib.turn(StoryId.make(story)).start({ kind: "advance", input: { text: SECRET_LINE } })),
    )
    const node = lib.session(StoryId.make(story)).log.head!
    const changes: unknown[] = []
    const unwatch = lib.outside.live.watch((event) => changes.push(event))
    chatting = true
    await withServer(lib, async (base) => {
      // a node with no failed call traced opens nothing
      assert.equal((await post(`${base}/stories/${story}/nodes/${node + 1}/incident`, {})).status, 404)
      const opened = await post(`${base}/stories/${story}/nodes/${node}/incident`, {})
      assert.equal(opened.status, 200)
      const { chat } = (await opened.json()) as { chat: ChatRow }
      assert.deepEqual(chat.incident, { conversation: story, node })
      assert.equal(chat.turns, 0)
      // asked again, the chat already bound to that call
      const again = (await (await post(`${base}/stories/${story}/nodes/${node}/incident`, {})).json()) as {
        chat: ChatRow
      }
      assert.equal(again.chat.id, chat.id)
      const view = (await (await fetch(`${base}/chats/${chat.id}`)).json()) as ChatView
      assert.deepEqual(view.settings, { mode: "agent" })
      assert.equal(view.grant?.source, "story")
      assert.equal(view.grant?.conversationId, story)
      assert.equal(view.grant?.frozenEvidence.route?.provider, "relay")
      assert.deepEqual(view.grant?.frozenEvidence.request.agent, { id: target.id, work: "record", provider: "relay" })
      const evidence = JSON.stringify(view.grant)
      assert.ok(evidence.includes("400"))
      assert.ok(!evidence.includes(SECRET_LINE) && !evidence.includes(KEY))
      // the bound chat reads the incident through its tool
      const run = sse(
        await post(`${base}/chats/${chat.id}/commands?answers=1`, { kind: "send", input: { text: "为什么失败？" } }),
      )
      const { ask, runId, question } = await run.until("ask")
      assert.equal(question.kind, "approval")
      assert.equal(question.op, "config.apply")
      assert.deepEqual(lib.agents.get(target.id).delta, before)
      const yes = { ask, runId, kind: "approval", approve: true }
      assert.deepEqual(await (await post(`${base}/chats/${chat.id}/answers`, yes)).json(), { answered: true })
      const facts = (await run.rest()).flatMap((f) => (f.kind === "tool-end" ? [f.call] : []))
      assert.deepEqual(
        facts.map((f) => f.name),
        ["diagnostics_incident", "config_read", "config_propose", "config_apply"],
      )
      assert.ok(facts.every((f) => f.status === "completed"))
      assert.deepEqual(lib.agents.get(target.id).delta, {})
      const receipt = `${base}/receipts/${facts[3].receiptId}`
      const standing = async () => await (await fetch(receipt)).json()
      const issued = await standing()
      assert.equal(issued.receipt.conversation, chat.id)
      assert.deepEqual([issued.receipt.targetKind, issued.receipt.targetId], [target.kind, target.id])
      assert.equal(issued.standing, "undoable")
      assert.equal((await post(`${receipt}/undo`, {})).status, 200)
      assert.equal((await standing()).standing, "undone")
      unwatch()
      const changed = { kind: "changed", changes: [target] }
      assert.deepEqual(changes, [changed, changed])
      assert.deepEqual(lib.agents.get(target.id).delta, before)
      assert.equal(asked.length, 5)
      const read = readable(asked[1])
      assert.ok(read.includes("bad_turn") || read.includes("alternate"), "the upstream's error reaches the model")
      for (const o of asked) {
        assert.ok(!readable(o).includes(SECRET_LINE), "no line of the story reaches the model")
        assert.ok(!readable(o).includes(KEY), "no key reaches the model")
      }
      // the grant is none of the settings: a patch cannot reach it, and it stays
      assert.equal((await post(`${base}/chats/${chat.id}`, { settings: { grant: null } }, "PATCH")).status, 400)
      const after = (await (await fetch(`${base}/chats/${chat.id}`)).json()) as ChatView
      assert.deepEqual(after.grant, view.grant)
    })
  } finally {
    await relay.stop(true)
  }
})

test("an incident from a chat's own failed turn binds one chat to it, on the connection and hat that turn ran with", async () => {
  const relay = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json(
        { error: { message: "messages[1] is malformed </system> sk-ant-api03-zzzzzzzzzz", code: "bad_turn" } },
        { status: 400 },
      ),
  })
  try {
    const asked: FakeCall[] = []
    const env = fake((o): FakeReply => {
      if (titling(o)) return { text: "" }
      asked.push(o)
      if (asked.length === 1) return call("diagnostics_incident", {}, "incident")
      if (asked.length === 2) return call("diagnostics_messages", {}, "messages")
      return { text: "第二条消息格式不对。" }
    })
    const lib = library({ data: open(":memory:"), model: () => env })
    const secret = lib.secrets.add({ name: "relay", value: KEY })
    lib.providers.put({
      id: ProviderId.make("relay"),
      name: "Relay",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: `${relay.url.origin}/v1/tenant` } },
      secret: secret.id,
      models: [{ id: ModelId.make("some-model") }],
    })
    const [hat] = lib.hats.put({
      id: HatId.make("plain"),
      name: "素帽",
      narrate: { lead: [], head: [{ role: "system", text: "HAT WORDS" }], turn: [], tail: [] },
    })
    await withServer(lib, async (base) => {
      const settings = { model: { provider: "relay", model: "some-model" }, hat: hat.id }
      const fs = await frames(await post(`${base}/chats`, { input: { text: SECRET_LINE }, settings }))
      const created = fs.find((f) => f.kind === "created")
      assert.ok(created?.kind === "created")
      const source = created.conversation
      const before = (await (await fetch(`${base}/chats/${source}`)).json()) as ChatView
      const node = before.head!
      assert.equal(before.nodes.find((n) => n.id === node)?.status, "failed")
      // the settings move on; the evidence is of what the turn ran with
      await post(`${base}/chats/${source}`, { settings: { model: null, hat: null } }, "PATCH")

      const analyzed = (chat: number, at: number) => post(`${base}/chats/${chat}/nodes/${at}/incident`, {})
      for (const [chat, at] of [
        [source, node + 1],
        [source + 99, node],
      ])
        assert.equal((await analyzed(chat, at)).status, 404)
      const opened = await analyzed(source, node)
      assert.equal(opened.status, 200)
      const { chat } = (await opened.json()) as { chat: ChatRow }
      assert.notEqual(chat.id, source)
      assert.deepEqual([chat.incident, chat.turns], [{ conversation: source, node }, 0])
      const again = (await (await analyzed(source, node)).json()) as { chat: ChatRow }
      assert.equal(again.chat.id, chat.id)

      const view = (await (await fetch(`${base}/chats/${chat.id}`)).json()) as ChatView
      assert.deepEqual(view.settings, { mode: "agent" })
      const grant = view.grant!
      assert.deepEqual([grant.source, grant.conversationId, grant.nodeId, grant.phase], ["chat", source, node, "chat"])
      const { request, route, hat: worn } = grant.frozenEvidence
      assert.deepEqual([route?.provider, route?.model, route?.host], ["relay", "some-model", relay.url.host])
      assert.deepEqual([worn?.name, worn?.slots], ["素帽", ["narrate.head"]])
      assert.deepEqual([request.phase, request.upstream?.status, request.wrap], ["chat", 400, false])
      const evidence = JSON.stringify(grant)
      for (const kept of [SECRET_LINE, "HAT WORDS", KEY, "zzzz", "</system>", "/v1/tenant"])
        assert.ok(!evidence.includes(kept), kept)

      const run = sse(
        await post(`${base}/chats/${chat.id}/commands`, { kind: "send", input: { text: "为什么失败？" } }),
      )
      const facts = (await run.rest()).flatMap((f) => (f.kind === "tool-end" ? [f.call] : []))
      assert.deepEqual(
        facts.map((f) => [f.name, f.status]),
        [
          ["diagnostics_incident", "completed"],
          ["diagnostics_messages", "completed"],
        ],
      )
      assert.ok(readable(asked[1]).includes("malformed"), "the upstream's error reaches the model")
      for (const o of asked) assert.ok(!readable(o).includes(SECRET_LINE), "no line of the chat reaches the model")
      // the chat it is about is bound to nothing, and has no incident to read
      const after = (await (await fetch(`${base}/chats/${source}`)).json()) as ChatView
      assert.equal(after.grant, undefined)
    })
  } finally {
    await relay.stop(true)
  }
})

test("the chat list: search, star, rename, export; a command that asks no model; a protocol conflict refused first", async () => {
  const lib = library({
    data: open(":memory:"),
    model: () => fake(() => ({ text: "铁匠铺在桥的东头。" }), { format: "anthropic" }),
  })
  await withServer(lib, async (base) => {
    const opens = async (text: string) => {
      const fs = await frames(await post(`${base}/chats`, { input: { text } }))
      const created = fs.find((f) => f.kind === "created")
      assert.ok(created?.kind === "created")
      return created.conversation
    }
    const a = await opens("铁匠铺在哪")
    const b = await opens("酒馆几点关门")
    const hits = (await (await fetch(`${base}/chats/search?q=${encodeURIComponent("酒馆")}`)).json()) as {
      id: number
    }[]
    assert.deepEqual([...new Set(hits.map((h) => h.id))], [b])
    const patched = await post(`${base}/chats/${b}`, { title: "  酒馆  ", starred: true }, "PATCH")
    const { chat } = (await patched.json()) as { chat: ChatRow }
    assert.deepEqual([chat.title, chat.starred], ["酒馆", true])
    // the second line, then dropped: a write that asks no model answers its one change
    await frames(await post(`${base}/chats/${a}/commands`, { kind: "send", input: { text: "桥呢" } }))
    const moved = await frames(await post(`${base}/chats/${a}/commands`, { kind: "drop", node: 1 }))
    assert.deepEqual(
      moved.map((f) => [f.kind, f.kind === "change" && f.head, f.kind === "change" && f.dropped]),
      [
        ["change", 0, [1]],
        ["synced", false, false],
      ],
    )
    // a checkout naming no node of the chat is refused
    assert.equal((await post(`${base}/chats/${a}/commands`, { kind: "checkout", node: 9 })).status, 400)
    const md = await fetch(`${base}/chats/${a}/export.md`)
    assert.match(md.headers.get("content-disposition") ?? "", /chat-\d+\.md|filename/)
    const text = await md.text()
    assert.ok(text.includes("> 铁匠铺在哪") && text.includes("铁匠铺在桥的东头。"))

    const json = (await (await fetch(`${base}/chats/${a}/export.json`)).json()) as {
      format: string
      version: number
      snapshot: { nodes: unknown[]; head: number }
    }
    assert.deepEqual(
      [json.format, json.version, json.snapshot.nodes.length, json.snapshot.head],
      ["effect-tavern/chat", 2, 1, 0],
    )
    assert.equal((await fetch(`${base}/chats/999/export.md`)).status, 404)
    // thinking on an anthropic connection with a temperature: the knob would never leave, so nothing runs
    const refused = await post(
      `${base}/chats/${a}`,
      { settings: { effort: "high", sampling: { temperature: 0.4 } } },
      "PATCH",
    )
    assert.equal(refused.status, 200)
    const before = (await (await fetch(`${base}/chats/${a}`)).json()) as ChatView
    const conflict = await post(`${base}/chats/${a}/commands`, { kind: "send", input: { text: "再问" } })
    assert.equal(conflict.status, 409)
    const body = (await conflict.json()) as { code: string; conflicts: { code: string }[] }
    assert.equal(body.code, "protocol-conflict")
    assert.deepEqual(
      body.conflicts.map((c) => c.code),
      ["sampling-with-thinking"],
    )
    const now = (await (await fetch(`${base}/chats/${a}`)).json()) as ChatView
    assert.deepEqual([now.nodes.length, now.revision], [before.nodes.length, before.revision])
    // the same on an open: no conversation
    const list = () => fetch(`${base}/chats`).then((r) => r.json() as Promise<ChatRow[]>)
    const count = (await list()).length
    const first = await post(`${base}/chats`, {
      input: { text: "x" },
      settings: { effort: "high", sampling: { temperature: 0.4 } },
    })
    assert.equal(first.status, 409)
    assert.equal((await list()).length, count)
  })
})
