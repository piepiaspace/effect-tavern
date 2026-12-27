// Cross-layer suspend/resume lifecycle, disconnect preservation, cold stop, orphan sweep, and live steer/followUp.
import assert from "node:assert/strict"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { test } from "vite-plus/test"
import { fake, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import type { ChatView } from "@effect-tavern/runtime/src/api-chats.ts"
import { defineOp, type AnyOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import { Effect, Schema } from "effect"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { call, post, sse, turns } from "./chat-driver.ts"
import { withServer, withTempDir } from "./helpers.ts"

const makeOps = () => {
  const counts = { read: 0, stampB: 0, stampC: 0 }
  const readOp = defineOp({
    name: "docs.probe",
    title: "Probe docs",
    description: "Read-only probe.",
    input: Schema.Struct({ tag: Schema.String }),
    output: Schema.Struct({ ok: Schema.Boolean }),
    effects: {},
    tier: "direct",
    run: () => Effect.sync(() => (counts.read++, { ok: true })),
  })
  const stampB = defineOp({
    name: "cards.stampb",
    title: "Stamp B",
    description: "First mutating op.",
    input: Schema.Struct({ mark: Schema.String }),
    output: Schema.Struct({ b: Schema.String }),
    effects: { mutatesAsset: true },
    tier: "direct",
    run: ({ mark }) => Effect.sync(() => (counts.stampB++, { b: mark })),
  })
  const stampC = defineOp({
    name: "cards.stampc",
    title: "Stamp C",
    description: "Second mutating op.",
    input: Schema.Struct({ mark: Schema.String }),
    output: Schema.Struct({ c: Schema.String }),
    effects: { mutatesAsset: true },
    tier: "direct",
    run: ({ mark }) => Effect.sync(() => (counts.stampC++, { c: mark })),
  })
  return { counts, ops: [...catalog, readOp as AnyOp, stampB as AnyOp, stampC as AnyOp] }
}

const openHost = (
  dir: string,
  ops: readonly AnyOp[],
  script: (o: FakeCall, n: number) => FakeReply | Promise<FakeReply>,
) => {
  const asked: FakeCall[] = []
  const file = join(dir, "t.db")
  const data = open(file)
  const model = fake(turns((o) => script(o, asked.push(o) - 1)))
  const lib = library({ data, chatOps: ops, model: () => model })
  return { file, data, lib, asked }
}

const gate = () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  return {
    entered: entered.promise,
    enter: () => entered.resolve(),
    open: () => release.resolve(),
    wait: release.promise,
  }
}

test("[A(done), B(approval1), C(approval2)] cold restart + two resume?answers=1 calls never re-run A or corrupt B/C to aborted", () =>
  withTempDir("chat-suspend-2x-", async (dir) => {
    const { counts, ops } = makeOps()
    let conv: number | undefined
    const h1 = openHost(dir, ops, () => ({
      text: "",
      toolCalls: [
        { name: "docs_probe", input: { tag: "A" }, id: "slot-a" },
        { name: "cards_stampb", input: { mark: "B" }, id: "slot-b" },
        { name: "cards_stampc", input: { mark: "C" }, id: "slot-c" },
      ],
    }))
    try {
      await withServer(h1.lib, async (base) => {
        const s = sse(
          await post(`${base}/chats?answers=1`, { input: { text: "run ABC" }, settings: { mode: "agent" } }),
        )
        conv = (await s.until("created")).conversation
        const askB = await s.until("ask")
        assert.equal(askB.question.kind, "approval")
        assert.equal(askB.question.toolCallId, "slot-b")
        // Persisted suspended node must keep A=completed, B=awaiting_input, C=called (NEVER aborted!).
        const mid = (await (await fetch(`${base}/chats/${conv}`)).json()) as ChatView
        assert.equal(mid.nodes[0].status, "suspended")
        const statuses = mid.nodes[0].steps[0].parts
          .filter((p) => p.type === "tool-call")
          .map((p) => [p.call.toolCallId, p.call.status])
        assert.deepEqual(statuses, [
          ["slot-a", "completed"],
          ["slot-b", "awaiting_input"],
          ["slot-c", "called"],
        ])
        assert.equal(mid.resumable?.[0]?.node, 0)
        await s.close()
      })
    } finally {
      await Effect.runPromise(h1.lib.close)
      h1.data.close()
    }
    assert.deepEqual(counts, { read: 1, stampB: 0, stampC: 0 })

    // Cold restart #1: resume B with ?answers=1 -> executes B, then suspends on C and asks C live over SSE!
    const h2 = openHost(dir, ops, () => ({ text: "All ABC done." }))
    try {
      await withServer(h2.lib, async (base) => {
        const v1 = (await (await fetch(`${base}/chats/${conv}`)).json()) as ChatView
        const [p1] = v1.resumable ?? []
        assert.ok(p1)
        const r1 = sse(
          await post(`${base}/chats/${conv}/resume?answers=1`, {
            runId: p1.runId,
            ask: p1.ask,
            kind: "approval",
            approve: true,
          }),
        )
        const askC = await r1.until("ask")
        assert.equal(askC.question.kind, "approval")
        assert.equal(askC.question.toolCallId, "slot-c")
        // Close stream without answering C to force a SECOND cold restart & resume!
        await r1.close()
      })
    } finally {
      await Effect.runPromise(h2.lib.close)
      h2.data.close()
    }
    assert.deepEqual(counts, { read: 1, stampB: 1, stampC: 0 })

    // Cold restart #2: resume C with ?answers=1 -> executes C, finishes step 1, A was NEVER re-run!
    const h3 = openHost(dir, ops, () => ({ text: "All ABC done." }))
    try {
      await withServer(h3.lib, async (base) => {
        const v2 = (await (await fetch(`${base}/chats/${conv}`)).json()) as ChatView
        assert.equal(v2.nodes[0].status, "suspended")
        const [p2] = v2.resumable ?? []
        assert.ok(p2)
        assert.equal(p2.ask, "slot-c")
        const r2 = sse(
          await post(`${base}/chats/${conv}/resume?answers=1`, {
            runId: p2.runId,
            ask: p2.ask,
            kind: "approval",
            approve: true,
          }),
        )
        await r2.rest()
        const final = (await (await fetch(`${base}/chats/${conv}`)).json()) as ChatView
        assert.equal(final.nodes[0].status, "generated")
        assert.equal(final.resumable, undefined)
      })
    } finally {
      await Effect.runPromise(h3.lib.close)
      h3.data.close()
    }
    assert.deepEqual(counts, { read: 1, stampB: 1, stampC: 1 })
  }))

test("interactive disconnect before ask preserves SQLite suspended + checkpoint; cold stop unlocks conversation", () =>
  withTempDir("chat-disconnect-stop-", async (dir) => {
    const { ops } = makeOps()
    const hold = gate()
    const h = openHost(dir, ops, async (_o, n) => {
      if (n === 0) {
        hold.enter()
        await hold.wait
        return call("cards_stampb", { mark: "B" }, "slot-b")
      }
      return { text: "Next turn succeeded." }
    })
    try {
      await withServer(h.lib, async (base) => {
        const s = sse(await post(`${base}/chats?answers=1`, { input: { text: "start" }, settings: { mode: "agent" } }))
        const { conversation: id } = await s.until("created")
        await hold.entered
        // Client disconnects while the model is still thinking -> answerers drops to 0 before ask() fires!
        await s.close()
        // Give the server a tick to process disconnect before releasing the model.
        await new Promise((r) => setTimeout(r, 40))
        hold.open()
        // Wait for the run fiber to flush suspended + exit cleanly without destroying agent_checkpoint.
        for (let i = 0; i < 40; i++) {
          const v = (await (await fetch(`${base}/chats/${id}`)).json()) as ChatView
          if (v.nodes[0]?.status === "suspended" && !v.chat.busy) break
          await new Promise((r) => setTimeout(r, 25))
        }
        const suspended = (await (await fetch(`${base}/chats/${id}`)).json()) as ChatView
        assert.equal(suspended.nodes[0].status, "suspended")
        assert.equal(suspended.chat.busy, false)
        assert.equal(suspended.resumable?.length, 1)
        assert.equal(suspended.resumable?.[0]?.ask, "slot-b")

        // Cold suspended POST /chats/:id/stop atomically settles to stopped and clears checkpoint!
        const stopped = (await (await post(`${base}/chats/${id}/stop`, {})).json()) as { stopped: string | null }
        assert.deepEqual(stopped, { stopped: "halted" })
        const afterStop = (await (await fetch(`${base}/chats/${id}`)).json()) as ChatView
        assert.equal(afterStop.nodes[0].status, "stopped")
        assert.equal(afterStop.resumable, undefined)

        // Conversation is unlocked: next user send succeeds!
        const next = sse(
          await post(`${base}/chats/${id}/commands?answers=1`, { kind: "send", input: { text: "continue" } }),
        )
        await next.rest()
        const afterSend = (await (await fetch(`${base}/chats/${id}`)).json()) as ChatView
        assert.equal(afterSend.nodes.length, 2)
        assert.equal(afterSend.nodes[1].status, "generated")
      })
    } finally {
      await Effect.runPromise(h.lib.close)
      h.data.close()
    }
  }))

test("online approval transitions SQLite suspended -> pending so crash during Step 1 is swept to failed (zero zombie suspended)", () =>
  withTempDir("chat-online-crash-", async (dir) => {
    const { ops } = makeOps()
    const step1Hold = gate()
    let conv: number | undefined
    const h1 = openHost(dir, ops, async (_o, n) => {
      if (n === 0) return call("cards_stampb", { mark: "B" }, "slot-b")
      step1Hold.enter()
      await step1Hold.wait
      return { text: "unreachable" }
    })
    try {
      await withServer(h1.lib, async (base) => {
        const s = sse(
          await post(`${base}/chats?answers=1`, { input: { text: "crash test" }, settings: { mode: "agent" } }),
        )
        const { runId } = await s.until("run")
        conv = (await s.until("created")).conversation
        const ask = await s.until("ask")
        await post(`${base}/chats/${conv}/answers`, {
          runId,
          ask: ask.ask,
          kind: "approval",
          approve: true,
        })
        await step1Hold.entered
        // Verify SQLite ALREADY has status="pending" and 0 checkpoint rows while Step 1 is in flight!
        const db = new Database(h1.file, { readonly: true })
        try {
          const cp = db.query("select count(*) as n from agent_checkpoint").get() as { n: number }
          const node = db.query("select json from node where id = 0").get() as { json: string }
          assert.equal(cp.n, 0)
          assert.equal((JSON.parse(node.json) as { status: string }).status, "pending")
        } finally {
          db.close()
        }
        await s.close()
      })
    } finally {
      step1Hold.open()
      h1.lib.abort()
      await Effect.runPromise(h1.lib.close)
      h1.data.close()
    }

    // Reopen on same SQLite file: orphan sweep converts pending -> failed; zero zombie suspended!
    const h2 = openHost(dir, ops, () => ({ text: "Recovered." }))
    try {
      await withServer(h2.lib, async (base) => {
        const view = (await (await fetch(`${base}/chats/${conv}`)).json()) as ChatView
        assert.equal(view.nodes[0].status, "failed")
        assert.equal(view.resumable, undefined)
        const next = sse(
          await post(`${base}/chats/${conv}/commands?answers=1`, { kind: "send", input: { text: "after crash" } }),
        )
        await next.rest()
        const after = (await (await fetch(`${base}/chats/${conv}`)).json()) as ChatView
        assert.equal(after.nodes[1].status, "generated")
      })
    } finally {
      await Effect.runPromise(h2.lib.close)
      h2.data.close()
    }
  }))

test("live steer and followUp deliver into active Agent run (including followUp after text-only step)", () =>
  withTempDir("chat-steer-followup-", async (dir) => {
    const { ops } = makeOps()
    const hold = gate()
    const seen: string[] = []
    const h = openHost(dir, ops, async (o, n) => {
      seen.push(JSON.stringify(o.prompt))
      if (n === 0) {
        hold.enter()
        await hold.wait
        return { text: "First text reply." }
      }
      return { text: "Follow-up reply." }
    })
    try {
      await withServer(h.lib, async (base) => {
        const s = sse(
          await post(`${base}/chats?answers=1`, { input: { text: "initial" }, settings: { mode: "agent" } }),
        )
        const { conversation: id } = await s.until("created")
        await hold.entered
        // Deliver a followUp while Step 0 (which produces text-only) is in flight!
        const res = await post(`${base}/chats/${id}/commands`, {
          kind: "followUp",
          input: { text: "also check the harbor" },
        })
        assert.equal(res.status, 200)
        hold.open()
        await s.rest()
        assert.equal(seen.length, 2, "followUp must trigger a follow-up model step after text-only reply")
        assert.match(seen[1], /also check the harbor/)
        const view = (await (await fetch(`${base}/chats/${id}`)).json()) as ChatView
        assert.equal(view.nodes[0].status, "generated")
      })
    } finally {
      await Effect.runPromise(h.lib.close)
      h.data.close()
    }
  }))

test("persisted ChatTurn.fault strips internal server stack trace", () =>
  withTempDir("chat-fault-nostack-", async (dir) => {
    const { ops } = makeOps()
    const h = openHost(dir, ops, () => {
      throw new Error("boom with secret stack")
    })
    try {
      await withServer(h.lib, async (base) => {
        const s = sse(
          await post(`${base}/chats?answers=1`, { input: { text: "fail me" }, settings: { mode: "agent" } }),
        )
        const { conversation: id } = await s.until("created")
        await s.rest()
        const view = (await (await fetch(`${base}/chats/${id}`)).json()) as ChatView
        assert.equal(view.nodes[0].status, "failed")
        assert.ok(view.nodes[0].fault)
        assert.equal("stack" in view.nodes[0].fault, false, "persisted node fault must not leak server stack")
      })
    } finally {
      await Effect.runPromise(h.lib.close)
      h.data.close()
    }
  }))
