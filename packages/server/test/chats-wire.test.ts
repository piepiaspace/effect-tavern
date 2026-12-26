import { test } from "vite-plus/test"
// The free chats on the wire (serve-chats.ts, #352), over a real listener against fake models: a conversation opened
// by its first line in one step, a retried open (same `requestId`) attaching to that run and never a second
// conversation; a multi-step tool turn whose write the scope asks about, answered over SSE; a late reader attaching
// mid-run with the snapshot and the question open; a stop after the first write leaving the node stopped, one before it
// leaving nothing; a first run refused before anything is written; a settings patch on a stale revision refused whole;
// a 70k first line kept uncut; a chat's blob read only through its own nodes and collected with it.
import assert from "node:assert/strict"
import { join } from "node:path"
import { run } from "../bin/tavern.ts"
import { Database } from "bun:sqlite"
import { fake, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import type { ChatView } from "@effect-tavern/runtime/src/api-chats.ts"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { call, post, sse, turns, withChatServer } from "./chat-driver.ts"
import { defineOp, type AnyOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import type { ChatRow } from "@effect-tavern/runtime/src/library.ts"
import { Effect, Schema, Stream } from "effect"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { withServer, withTempDir } from "./helpers.ts"

const BIG = Array.from({ length: 2500 }, (_, i) => `line ${i}: ${"x".repeat(32)}`).join("\n") // ~100 KB
const stamped: string[] = []
/** The test's own operations beside the catalog: a write the scope weighs, a 100 KB answer kept by hash. */
const stamp = defineOp({
  name: "cards.stamp",
  title: "Stamp a card",
  description: "Stamp a card with a mark.",
  input: Schema.Struct({ mark: Schema.String }),
  output: Schema.Struct({ stamped: Schema.String }),
  effects: { mutatesAsset: true },
  tier: "direct",
  run: ({ mark }) => Effect.sync(() => (stamped.push(mark), { stamped: mark })),
})
const dump = defineOp({
  name: "docs.dump",
  title: "Dump the log",
  description: "The whole log.",
  input: Schema.Struct({}),
  output: Schema.String,
  effects: {},
  tier: "direct",
  run: () => Effect.succeed(BIG),
})
const ops: readonly AnyOp[] = [...catalog, ...([stamp, dump] as readonly AnyOp[])]

/** A gate a model call waits at until it opens; `entered` says a call reached it. */
const gate = () => {
  const entered = Promise.withResolvers<void>()
  const opened = Promise.withResolvers<void>()
  return {
    entered: entered.promise,
    enter: () => entered.resolve(),
    open: () => opened.resolve(),
    wait: opened.promise,
  }
}

/** A library on a file, its model answering each request with `script`'s reply; every request kept. */
const opened = (dir: string, script: (o: FakeCall, n: number) => FakeReply | Promise<FakeReply>, model = true) => {
  const asked: FakeCall[] = []
  const m = fake(turns((o) => script(o, asked.push(o) - 1)))
  const file = join(dir, "t.db")
  const data = open(file)
  const lib = library({ data, chatOps: ops, ...(model && { model: () => m }) })
  return { lib, data, asked, raw: () => new Database(file, { readonly: true }) }
}
const prose = (t: ChatTurn) =>
  t.steps
    .flatMap((s) => s.parts)
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join("")

test("POST /chats opens a conversation by its first line; the same requestId attaches to that run, never a second", () =>
  withTempDir("chats-wire-", async (dir) => {
    const held = gate()
    const { lib, asked } = opened(dir, async () => {
      held.enter()
      await held.wait
      return { text: "你好，我在。" }
    })
    await withServer(lib, async (base) => {
      const open = { input: { text: "你好" }, requestId: "r-1" }
      const first = sse(await post(`${base}/chats`, open))
      const run = await first.until("run")
      const created = await first.until("created")
      await held.entered
      // the connection dropped and the client tries again: the same conversation, the same run
      const again = sse(await post(`${base}/chats`, open))
      assert.deepEqual(await again.next(), created)
      const attach = await again.until("attach")
      assert.equal(attach.runId, run.runId)
      assert.equal(attach.turn?.status, "pending")
      held.open()
      await Promise.all([first.rest(), again.rest()])
      for (const s of [first.seen, again.seen]) assert.ok(s.some((f) => f.kind === "text" && f.text === "你好，我在。"))
      const list = (await (await fetch(`${base}/chats`)).json()) as ChatRow[]
      assert.deepEqual(
        list.map((c) => [c.id, c.busy]),
        [[created.conversation, false]],
      )
      const firstSync = first.seen.find((f) => f.kind === "synced")
      const againSync = again.seen.find((f) => f.kind === "synced")
      assert.ok(firstSync && againSync, "both subscribers receive a synced frame")
      assert.equal(firstSync.chat.updated, list[0].updated, "synced timestamp matches committed SQLite row")
      assert.equal(againSync.chat.updated, firstSync.chat.updated, "all subscribers share the exact committed updated")
      assert.deepEqual(firstSync.chat, list[0])
      assert.deepEqual(againSync.chat, list[0])
      assert.equal(asked.length, 1)
      const view = (await (await fetch(`${base}/chats/${created.conversation}`)).json()) as ChatView
      assert.deepEqual(
        view.nodes.map((n) => [n.input.text, n.status, prose(n)]),
        [["你好", "generated", "你好，我在。"]],
      )
      // a requestId whose open is over answers its conversation and nothing more
      const late = sse(await post(`${base}/chats`, open))
      assert.deepEqual(await late.rest(), [created])
    })
  }))

test("a tool turn's write the scope asks about is asked over SSE, answered by its run, and the turn goes on", () =>
  withTempDir("chats-wire-", async (dir) => {
    stamped.length = 0
    const { lib, asked } = opened(dir, (o, n) =>
      n === 0
        ? call("docs_search", { query: "风格" }, "c1")
        : n === 1
          ? call("cards_stamp", { mark: "★" }, "c2")
          : { text: "盖好了。" },
    )
    await withServer(lib, async (base) => {
      const settings = { mode: "agent" }
      // a reader that does not answer is never asked: the question is refused at once
      const unheard = sse(await post(`${base}/chats`, { input: { text: "盖个章" }, settings }))
      const { conversation: quiet } = await unheard.until("created")
      await unheard.rest()
      assert.ok(!unheard.seen.some((f) => f.kind === "ask"))
      assert.deepEqual(stamped, [])
      const denied = (await (await fetch(`${base}/chats/${quiet}`)).json()) as ChatView
      const facts = denied.nodes[0].steps.flatMap((s) =>
        s.parts.flatMap((p) => (p.type === "tool-call" ? [p.call] : [])),
      )
      assert.deepEqual(
        facts.map((c) => [c.name, c.status]),
        [
          ["docs_search", "completed"],
          ["cards_stamp", "denied"],
        ],
      )
      // the player's client answers
      asked.length = 0
      const s = sse(await post(`${base}/chats?answers=1`, { input: { text: "盖个章" }, settings }))
      const { runId } = await s.until("run")
      const { conversation } = await s.until("created")
      const ask = await s.until("ask")
      assert.equal(ask.question.kind, "approval")
      assert.equal(ask.question.op, "cards.stamp")
      assert.equal(ask.question.because, "mutatesAsset")
      // an answer naming another run reaches nothing
      const wrong = await post(`${base}/chats/${conversation}/answers`, {
        runId: crypto.randomUUID(),
        ask: ask.ask,
        kind: "approval",
        approve: true,
      })
      assert.deepEqual(await wrong.json(), { answered: false })
      const right = await post(`${base}/chats/${conversation}/answers`, {
        runId,
        ask: ask.ask,
        kind: "approval",
        approve: true,
      })
      assert.deepEqual(await right.json(), { answered: true })
      await s.rest()
      assert.ok(s.seen.some((f) => f.kind === "answered" && f.answered))
      assert.deepEqual(stamped, ["★"])
      const view = (await (await fetch(`${base}/chats/${conversation}`)).json()) as ChatView
      assert.equal(prose(view.nodes[0]), "盖好了。")
      assert.equal(view.nodes[0].steps.length, 3)
      // each step's request, as it was sent, under the node
      const calls = (await (await fetch(`${base}/chats/${conversation}/nodes/0/calls`)).json()) as {
        step: number
        msgs: readonly unknown[]
        trace?: readonly { index: number; source?: { label?: string } }[]
      }[]
      assert.deepEqual(
        calls.map((c) => c.step),
        [0, 1, 2],
      )
      assert.ok(calls.every((call) => call.trace?.length === call.msgs.length))
      assert.ok(calls[0]?.trace?.some((trace) => trace.source?.label === "input"))
      // no exchange or call of the logbook's reaches a reader
      assert.ok(!s.seen.some((f) => (f.kind as string) === "exchange" || (f.kind as string) === "call"))
    })
  }))

test("a bare denial stops the turn before another model step", () =>
  withTempDir("chats-deny-stop-", async (dir) => {
    stamped.length = 0
    const { lib, asked } = opened(dir, (_o, n) =>
      n === 0 ? call("cards_stamp", { mark: "★" }, "deny-stop") : { text: "This step must not run." },
    )
    await withServer(lib, async (base) => {
      const stream = sse(
        await post(`${base}/chats?answers=1`, {
          input: { text: "盖个章" },
          settings: { mode: "agent" },
        }),
      )
      const { runId } = await stream.until("run")
      const { conversation } = await stream.until("created")
      const ask = await stream.until("ask")
      const answer = await post(`${base}/chats/${conversation}/answers`, {
        runId,
        ask: ask.ask,
        kind: "approval",
        approve: false,
      })
      assert.deepEqual(await answer.json(), { answered: true })
      await stream.rest()

      assert.equal(asked.length, 1, "a bare denial must not call the model again")
      assert.deepEqual(stamped, [])
      const view = (await (await fetch(`${base}/chats/${conversation}`)).json()) as ChatView
      assert.equal(view.nodes[0].status, "stopped")
      const calls = view.nodes[0].steps.flatMap((step) =>
        step.parts.flatMap((part) => (part.type === "tool-call" ? [part.call] : [])),
      )
      assert.deepEqual(
        calls.map((call) => [call.name, call.status]),
        [["cards_stamp", "denied"]],
      )
    })
  }))

test("a denial with feedback returns the reason to the model for a correction", () =>
  withTempDir("chats-deny-feedback-", async (dir) => {
    stamped.length = 0
    const feedback = "Use a safer alternative."
    const { lib, asked } = opened(dir, (_o, n) =>
      n === 0 ? call("cards_stamp", { mark: "★" }, "deny-feedback") : { text: "I'll revise that." },
    )
    await withServer(lib, async (base) => {
      const stream = sse(
        await post(`${base}/chats?answers=1`, {
          input: { text: "盖个章" },
          settings: { mode: "agent" },
        }),
      )
      const { runId } = await stream.until("run")
      const { conversation } = await stream.until("created")
      const ask = await stream.until("ask")
      const answer = await post(`${base}/chats/${conversation}/answers`, {
        runId,
        ask: ask.ask,
        kind: "approval",
        approve: false,
        feedback,
      })
      assert.deepEqual(await answer.json(), { answered: true })
      await stream.rest()

      assert.equal(asked.length, 2, "feedback denial should continue through a model correction step")
      assert.match(JSON.stringify(asked[1]?.prompt), /Use a safer alternative\./)
      assert.deepEqual(stamped, [])
      const view = (await (await fetch(`${base}/chats/${conversation}`)).json()) as ChatView
      assert.equal(view.nodes[0].status, "generated")
      assert.equal(prose(view.nodes[0]), "I'll revise that.")
    })
  }))

test("a persisted Agent question resumes after its chat holder restarts", () =>
  withTempDir("chats-resume-", async (dir) => {
    const items = [{ id: "tone", question: "What tone?", options: [{ id: "warm", label: "Warm" }] }]
    const first = opened(dir, () => call("ask_user", { items }, "question"))
    let conversation: number | undefined
    try {
      await withServer(first.lib, async (base) => {
        const stream = sse(
          await post(`${base}/chats?answers=1`, {
            input: { text: "write a greeting" },
            settings: { mode: "agent" },
          }),
        )
        conversation = (await stream.until("created")).conversation
        const ask = await stream.until("ask")
        assert.equal(ask.question.kind, "choice")
        const raw = first.raw()
        try {
          const saved = raw.query("select json from agent_checkpoint").get() as { json: string }
          const checkpoint = JSON.parse(saved.json) as Record<string, unknown>
          assert.equal("messagesBeforeSealedResponse" in checkpoint, false)
          assert.equal("sealedAssistantResponse" in checkpoint, false)
        } finally {
          raw.close()
        }
        await stream.close()
      })
    } finally {
      await Effect.runPromise(first.lib.close)
      first.data.close()
    }

    assert.ok(conversation !== undefined)
    const second = opened(dir, () => ({ text: "A warm hello." }))
    try {
      await withServer(second.lib, async (base) => {
        const before = (await (await fetch(`${base}/chats/${conversation}`)).json()) as ChatView
        assert.equal(before.nodes[0].status, "suspended")
        assert.deepEqual(
          before.resumable?.map((item) => [item.ask, item.question.kind]),
          [["question", "choice"]],
        )
        const [pending] = before.resumable
        const stream = sse(
          await post(`${base}/chats/${conversation}/resume`, {
            runId: pending.runId,
            ask: pending.ask,
            kind: "choice",
            answers: { tone: { selected: ["warm"] } },
          }),
        )
        const frames = await stream.rest()
        assert.ok(frames.some((frame) => frame.kind === "text"))
        assert.ok(!frames.some((frame) => frame.kind === "error"))
        assert.equal(second.asked.length, 1)

        const after = (await (await fetch(`${base}/chats/${conversation}`)).json()) as ChatView
        assert.equal(after.nodes[0].status, "generated")
        assert.equal(prose(after.nodes[0]), "A warm hello.")
        assert.equal(after.resumable, undefined)
        const calls = after.nodes[0].steps.flatMap((step) =>
          step.parts.flatMap((part) => (part.type === "tool-call" ? [part.call] : [])),
        )
        assert.deepEqual(
          [calls[0].name, calls[0].status, calls[0].output],
          [
            "ask_user",
            "completed",
            { storage: "inline", value: { kind: "choice", answers: { tone: { selected: ["warm"] } } } },
          ],
        )
      })
    } finally {
      await Effect.runPromise(second.lib.close)
      second.data.close()
    }
  }))

test("reading just an attach or retried open prefix does not leave a phantom approver", () =>
  withTempDir("chats-wire-", async (dir) => {
    const held = gate()
    const { lib } = opened(dir, async (_o, n) => {
      if (n) return { text: "done" }
      held.enter()
      await held.wait
      return call("cards_stamp", { mark: "x" }, "write")
    })
    await withServer(lib, async (base) => {
      const input = { input: { text: "go" }, settings: { mode: "agent" }, requestId: "short-read" }
      const first = sse(await post(`${base}/chats`, input))
      const { conversation } = await first.until("created")
      await held.entered
      try {
        await Effect.runPromise(Stream.runHead(lib.chats.open(input, true)))
        await Effect.runPromise(Stream.runHead(lib.chats.attach(conversation, true)!))
      } finally {
        held.open()
      }
      for (let f = await first.next(); f; f = await first.next()) {
        if (f.kind === "ask") {
          lib.chats.stop(conversation)
          assert.fail("a reader that left was counted as an approver")
        }
      }
      assert.ok(first.seen.some((f) => f.kind === "tool-end" && f.call.status === "denied"))
    })
  }))

test("a late reader attaches mid-run with the snapshot and the question open, answers it, and a stop names its run", () =>
  withTempDir("chats-wire-", async (dir) => {
    stamped.length = 0
    const held = gate()
    const { lib } = opened(dir, async (_o, n) => {
      if (n === 0) return call("cards_stamp", { mark: "☆" }, "c1")
      held.enter()
      await held.wait
      return { text: "写了一半", cut: true }
    })
    await withServer(lib, async (base) => {
      const settings = { mode: "agent" }
      const s = sse(await post(`${base}/chats?answers=1`, { input: { text: "盖章" }, settings }))
      const { runId } = await s.until("run")
      const { conversation: id } = await s.until("created")
      const ask = await s.until("ask")
      assert.equal((await fetch(`${base}/chats`).then((r) => r.json()))[0].busy, true)
      // the first tab goes away; another attaches with the question still open, and answers it
      await s.close()
      const late = sse(await fetch(`${base}/chats/${id}/run?answers=1`))
      const attach = await late.until("attach")
      assert.equal(attach.runId, runId)
      assert.deepEqual(
        attach.asks.map((a) => [a.ask, a.question.kind === "approval" && a.question.op]),
        [[ask.ask, "cards.stamp"]],
      )
      assert.equal(attach.turn?.status, "suspended")
      await post(`${base}/chats/${id}/answers`, { runId, ask: ask.ask, kind: "approval", approve: true })
      await held.entered
      // a command while the run holds the chat is refused, and so is its deletion
      assert.equal(
        (await post(`${base}/chats/${id}/commands`, { kind: "send", input: { text: "又一句" } })).status,
        409,
      )
      assert.equal((await fetch(`${base}/chats/${id}`, { method: "DELETE" })).status, 409)
      // a stop naming another run reaches nothing; naming this one halts it after its first write
      const other = await post(`${base}/chats/${id}/stop`, { runId: crypto.randomUUID() })
      assert.deepEqual(await other.json(), { stopped: null })
      assert.deepEqual(await (await post(`${base}/chats/${id}/stop`, { runId })).json(), { stopped: "halted" })
      held.open()
      await late.rest()
      const view = (await (await fetch(`${base}/chats/${id}`)).json()) as ChatView
      assert.equal(view.nodes[0].status, "stopped")
      assert.deepEqual(stamped, ["☆"])
      // idle: nothing to attach to
      assert.equal((await fetch(`${base}/chats/${id}/run`)).status, 204)
    })
  }))

test("a first run refused leaves no conversation behind; the earliest stop finds its first node written", () =>
  withTempDir("chats-wire-", async (dir) => {
    const none = opened(dir, () => ({ text: "" }), false)
    await withServer(none.lib, async (base) => {
      const res = await post(`${base}/chats`, { input: { text: "你好" } })
      assert.equal(res.status, 400)
      assert.equal(((await res.json()) as { code: string }).code, "no-model")
      // a body the wire does not know is refused before anything too
      assert.equal((await post(`${base}/chats`, { input: { text: "你好" }, grant: {} })).status, 400)
      assert.deepEqual(await (await fetch(`${base}/chats`)).json(), [])
    })
    // the run writes its pending node in the step that begins it (run-gate.ts `begin` forks it at once), so no stop,
    // not even one in the same step as the open, comes before that write: the earliest halts it, the node `stopped`
    const { lib, asked } = opened(dir, () => ({ text: "不该有" }))
    const frames = lib.chats.open({ input: { text: "你好" }, requestId: "r-2" })
    const [first] = Effect.runSync(Stream.runCollect(Stream.take(frames, 1)))
    assert.equal(first?.kind, "run")
    const [row] = lib.chats.list()
    assert.ok(row?.busy)
    assert.deepEqual(lib.chats.stop(row.id, first.kind === "run" ? first.runId : undefined), { stopped: "halted" })
    await new Promise((f) => setTimeout(f, 20))
    assert.equal(lib.chats.list()[0]?.busy, false)
    assert.deepEqual(
      lib.chats.get(row.id).nodes.map((n) => [n.input.text, n.status, prose(n)]),
      [["你好", "stopped", ""]],
    )
    assert.ok(asked.length <= 1)
  }))

test("a settings patch on a stale revision is refused whole; a 70k first line is kept uncut", () =>
  withTempDir("chats-wire-", async (dir) => {
    const long = "长".repeat(70_000)
    const { lib, asked } = opened(dir, () => ({ text: "收到" }))
    await withServer(lib, async (base) => {
      const s = sse(await post(`${base}/chats`, { input: { text: long } }))
      const { conversation: id } = await s.until("created")
      await s.rest()
      const view = (await (await fetch(`${base}/chats/${id}`)).json()) as ChatView
      assert.equal(view.nodes[0].input.text, long)
      const sent = asked[0].prompt.flatMap((m) =>
        m.role === "user" ? m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])) : [],
      )
      assert.ok(sent.includes(long))
      const patch = (body: unknown) => post(`${base}/chats/${id}`, body, "PATCH")
      const ok = await patch({ settings: { systemPrompt: "简短" }, title: "长句", expectedRevision: view.revision })
      assert.equal(ok.status, 200)
      const patched = (await ok.json()) as { chat: ChatRow; revision: string }
      assert.equal(patched.chat.title, "长句")
      assert.notEqual(patched.revision, view.revision)
      // on the revision read before: nothing is written, the title neither
      const stale = await patch({ settings: { systemPrompt: "啰嗦" }, title: "别改", expectedRevision: view.revision })
      assert.equal(stale.status, 409)
      const now = (await (await fetch(`${base}/chats/${id}`)).json()) as ChatView
      assert.equal(now.chat.title, "长句")
      assert.equal(now.settings.systemPrompt, "简短")
      // the grant is the host's: no PATCH writes it
      assert.equal((await patch({ grant: { conversationId: 1 } })).status, 400)
      assert.equal(now.grant, undefined)
    })
  }))

test("a chat's blob is read only through its own nodes, and goes with it", () =>
  withTempDir("chats-wire-", async (dir) => {
    const { lib, raw } = opened(dir, (_o, n) => (n % 2 === 0 ? call("docs_dump", {}, `d${n}`) : { text: "看完了" }))
    await withServer(lib, async (base) => {
      const settings = { mode: "agent" }
      const opens = async () => {
        const s = sse(await post(`${base}/chats`, { input: { text: "全部日志" }, settings }))
        const { conversation } = await s.until("created")
        await s.rest()
        return conversation
      }
      const a = await opens()
      const view = (await (await fetch(`${base}/chats/${a}`)).json()) as ChatView
      const ref = JSON.stringify(view.nodes[0].steps).match(/"hash":"([0-9a-f]{64})"/)?.[1]
      assert.ok(ref, "the 100 KB output is kept apart by hash")
      const blob = await fetch(`${base}/chats/${a}/blobs/${ref}`)
      assert.equal(blob.status, 200)
      assert.ok((await blob.text()).includes("line 2499"))
      const b = await opens()
      const c = await opens()
      // c names the same blob, a story or a stranger does not
      assert.equal((await fetch(`${base}/chats/999/blobs/${ref}`)).status, 404)
      const count = () => {
        const db = raw()
        try {
          return (db.query("select count(*) as n from blob where hash = ?").get(ref) as { n: number }).n
        } finally {
          db.close()
        }
      }
      assert.equal(count(), 1)
      const left = (await (await fetch(`${base}/chats/${a}`, { method: "DELETE" })).json()) as ChatRow[]
      assert.deepEqual(
        left.map((r) => r.id).sort((x, y) => x - y),
        [b, c].sort((x, y) => x - y),
      )
      assert.equal(count(), 1) // b and c still name it
      assert.equal((await fetch(`${base}/chats/${a}/blobs/${ref}`)).status, 404)
      const none = await fetch(`${base}/chats`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: [b, c] }),
      })
      assert.deepEqual(await none.json(), [])
      assert.equal(count(), 0)
    })
  }))

const items = [
  {
    id: "tone",
    question: "Tone?",
    options: [
      { id: "a", label: "Quiet", recommended: true },
      { id: "b", label: "Loud" },
    ],
  },
  {
    id: "who",
    question: "Who?",
    multiSelect: true,
    options: [
      { id: "x", label: "X" },
      { id: "y", label: "Y" },
    ],
  },
  { id: "what", question: "What else?", options: [], placeholder: "Your idea" },
]

test("CLI answers choices and enables auto-apply before the next write, preserving step and wait facts", () =>
  withTempDir("chat-ask-", async (dir) => {
    stamped.length = 0
    const { lib, asked } = opened(dir, (_, n) =>
      n === 0
        ? call("ask_user", { items }, "q")
        : n < 3
          ? call("cards_stamp", { mark: String(n) }, "stamp" + n)
          : { text: "Done", usage: { input: 42, output: 3, cacheRead: 0, cacheWrite: 0 } },
    )
    await withChatServer(lib, async (base) => {
      const input = { text: "", refs: [{ kind: "card", id: "rain", label: "Rain" }] }
      const s = sse(await post(base + "/chats?answers=1", { input, settings: { mode: "agent" } }))
      const { conversation: id } = await s.until("created")
      const { ask, runId, question } = await s.until("ask")
      assert.deepEqual(question, { kind: "choice", items, toolCallId: "q" })
      const answer = async (questionId: string, reply: string) => {
        let out = "",
          err = ""
        const code = await run(["--server", base, "--json", "chat", "answer", String(id), runId, questionId, reply], {
          env: { DATA: dir },
          cwd: dir,
          home: dir,
          out: { write: (s) => void (out += s) },
          err: { write: (s) => void (err += s) },
        })
        assert.equal(code, 0, err)
        return JSON.parse(out).answered
      }
      const answers = {
        tone: { selected: ["a"] },
        who: { selected: ["x", "y"], freeText: "and z" },
        what: { selected: [], freeText: "星空" },
      }
      const choice = { kind: "choice", answers }
      assert.equal(await answer(ask, "yes"), false)
      assert.equal(
        await answer(ask, JSON.stringify({ ...choice, answers: { ...answers, tone: { selected: ["a", "b"] } } })),
        false,
      )
      assert.equal(await answer(ask, JSON.stringify(choice)), true)
      const next = await s.until("ask")
      assert.equal(next.question.kind, "approval")
      const always = { kind: "approval", approve: true, enableAutoApply: true }
      assert.equal(await answer(next.ask, JSON.stringify(always)), true)
      while (await s.next())
        if (s.seen.at(-1)?.kind === "ask") {
          lib.chats.stop(id)
          assert.fail("auto-apply did not take effect")
        }
      assert.deepEqual(stamped, ["1", "2"])
      assert.match(JSON.stringify(asked[1].prompt), /星空/)
      const view = (await (await fetch(base + "/chats/" + id)).json()) as ChatView
      assert.equal(view.settings.autoApply, true)
      const t = view.nodes[0]
      assert.deepEqual(t.input, input)
      const calls = t.steps.flatMap((step) => step.parts.flatMap((p) => (p.type === "tool-call" ? [p.call] : [])))
      assert.deepEqual(calls[0].output, { storage: "inline", value: choice })
      assert.ok(calls[0].waitMs && calls[1].waitMs)
      assert.equal(calls[2].waitMs, undefined)
      assert.equal(t.stats?.waitMs, calls[0].waitMs + calls[1].waitMs)
      const steps = s.seen.filter((f) => f.kind === "step-end")
      assert.deepEqual(
        steps.map((f) => [f.step, f.finishReason]),
        [
          [0, "tool-calls"],
          [1, "tool-calls"],
          [2, "tool-calls"],
          [3, "stop"],
        ],
      )
      assert.equal(
        t.stats?.ms,
        steps.reduce((sum, f) => sum + f.ms, 0),
      )
      assert.equal(t.stats?.lastStepInputTokens, 42)
    })
  }))

test("ask_user returns unavailable unattended and retains the wait when stopped", () =>
  withTempDir("chat-ask-", async (dir) => {
    const { lib } = opened(dir, (o) =>
      o.prompt.at(-1)?.role === "user" ? call("ask_user", { items }, "q") : { text: "ok" },
    )
    await withServer(lib, async (base) => {
      const request = { input: { text: "hi" }, settings: { mode: "agent" } }
      const quiet = await sse(await post(base + "/chats", request)).rest()
      assert.ok(quiet.some((f) => f.kind === "tool-end" && f.call.error?.code === "unavailable"))
      const s = sse(await post(base + "/chats?answers=1", request))
      const { conversation: id } = await s.until("created")
      const { runId } = await s.until("ask")
      await post(base + "/chats/" + id + "/stop", { runId })
      const frames = await s.rest()
      const end = frames.find((f) => f.kind === "tool-end")
      assert.ok(end?.call.waitMs && end.call.waitMs > 0)
      const stopped = frames.findLast((f) => f.kind === "change")
      assert.equal(stopped?.node?.status, "stopped")
      assert.equal(stopped.node.stats?.waitMs, end.call.waitMs)
    })
  }))
