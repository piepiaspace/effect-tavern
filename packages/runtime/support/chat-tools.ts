// A real multi-step chat turn end to end (#352), on a fake model and the capability catalog, against whatever store a
// caller opens: the runtime's in memory (test/chat-tools.test.ts) and the server's SQLite (server test/chat-store.test.ts)
// run the same scenarios. The manual searched and then an answer; a write the scope asks about, approved, denied, asked
// with nobody to answer, and left open across a detach and an attach through the run gate; the scope lowered between
// two steps binding the second; a 100 KB output kept whole by hash beside its node and paged back, in its turn and a
// later one; a Stop while a tool runs; and a branch switch that runs no tool again, the past sent back in the same bytes.
import { it } from "@effect/vitest"
import { fake, fakeText, type FakeCall, type FakeReply, type Model } from "@effect-tavern/provider"
import { Deferred, Effect, Fiber, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import { resolveAgents, type AgentDelta } from "../src/agents/index.ts"
import type { ChatModelPair, ChatSettings, ChatToolCallFact, ChatTurn } from "../src/chat.ts"
import type { ChatFrame, ChatAnswer, ChatQuestion } from "../src/chat-protocol.ts"
import { makeChatSession, type ChatSession } from "../src/chat-session.ts"
import type { ChatStore } from "../src/chat-store.ts"
import type { ChatCatalog } from "../src/chat-tools.ts"
import { defineOp, type AnyOp } from "../src/catalog/op.ts"
import { catalog } from "../src/catalog/registry.ts"
import { ModelId, NodeId, ProviderId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { makeRunGate } from "../src/run-gate.ts"
import { makeRunSignal } from "../src/run-signal.ts"
import type { ChatCall } from "../src/session.ts"
import { hashUtf8 } from "../src/storage.ts"

/** A store a scenario runs on, fresh each time, with the calls it filed (the Inspector's table). */
export interface OpenedChat {
  readonly store: ChatStore
  readonly calls: () => readonly ChatCall[]
}

const MAIN: ChatModelPair = { provider: ProviderId.make("vendor"), model: ModelId.make("main") }
const BIG = Array.from({ length: 2500 }, (_, i) => `line ${i}: ${"x".repeat(32)}`).join("\n") // ~100 KB

/** The test's own operations beside the registry's: a write the scope weighs, a 100 KB answer, one that waits. */
const fixtures = () => {
  const stamped: string[] = []
  const started = Deferred.makeUnsafe<void>()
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
  const broken = defineOp({
    name: "docs.broken",
    title: "Unavailable",
    description: "Storage defect",
    input: Schema.Struct({}),
    output: Schema.String,
    effects: {},
    tier: "direct",
    run: () =>
      Effect.sync(() => {
        throw new Error("missing table")
      }),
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
  const hold = defineOp({
    name: "docs.hold",
    title: "Wait",
    description: "Waits.",
    input: Schema.Struct({}),
    output: Schema.String,
    effects: {},
    tier: "direct",
    run: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
  })
  const tools: ChatCatalog = { ops: [...catalog, ...([stamp, dump, hold, broken] as readonly AnyOp[])], ports: {} }
  return { tools, stamped, started }
}

/** A model that answers each request with the next reply `script` makes of it; every request kept. */
const scripted = (script: (o: FakeCall, n: number) => FakeReply) => {
  const asked: FakeCall[] = []
  const model: Model = fake((o) => script(o, asked.push(o) - 1))
  return { asked, model }
}
const call = (name: string, input: unknown, id: string) => ({ text: "", toolCalls: [{ name, input, id }] })
const facts = (t: ChatTurn): ChatToolCallFact[] =>
  t.steps.flatMap((s) => s.parts.flatMap((p) => (p.type === "tool-call" ? [p.call] : [])))
const prose = (t: ChatTurn) =>
  t.steps
    .flatMap((s) => s.parts)
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join("")
/** The tool results a request carries, as the model reads them. */
const results = (o: FakeCall) =>
  o.prompt.flatMap((m) =>
    m.role === "tool"
      ? m.content.flatMap((p) => (p.type === "tool-result" ? [{ id: p.toolCallId, output: p.output }] : []))
      : [],
  )
const resultText = (o: FakeCall, id: string) => {
  const out = results(o).find((r) => r.id === id)?.output
  const value = out && "value" in out ? out.value : ""
  return typeof value === "string" ? value : JSON.stringify(value)
}

/** The next macrotask: the gate's fibers run on the default runtime. */
const tick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
const until = (what: string, ok: () => boolean, left = 1000): Effect.Effect<void> =>
  ok()
    ? Effect.void
    : left === 0
      ? Effect.sync(() => assert.fail(`never: ${what}`))
      : tick.pipe(Effect.andThen(Effect.suspend(() => until(what, ok, left - 1))))

export const chatToolScenarios = (where: string, open: (settings: ChatSettings) => OpenedChat) => {
  const session = (settings: ChatSettings, model: Model, role: AgentDelta = {}) => {
    const opened = open(settings)
    const f = fixtures()
    let author = role
    const S = makeChatSession({
      store: opened.store,
      models: { resolve: () => ({ pair: MAIN, model }) },
      catalog: { ...f.tools, author: () => resolveAgents({ "builtin:author": author })["builtin:author"] },
    })
    return { ...opened, ...f, S, setAuthor: (delta: AgentDelta) => void (author = delta) }
  }
  const send = (S: ChatSession, text: string, signal = makeRunSignal<ChatQuestion, ChatAnswer>().signal) =>
    Stream.runCollect(S.perform({ kind: "send", input: { text } }, signal))
  const node = (S: ChatSession, id: number) => Log.get(S.log, NodeId.make(id))
  /** The conversation under its run gate, as a host holds it. */
  const gated = (S: ChatSession) => {
    const gate = makeRunGate(S.adapter)
    const read = (events: Stream.Stream<unknown>) => {
      const seen: ChatFrame[] = []
      const fiber = Effect.runFork(Stream.runForEach(events, (e) => Effect.sync(() => void seen.push(e as ChatFrame))))
      return { seen, fiber, done: Fiber.join(fiber).pipe(Effect.as(seen)) }
    }
    return { gate, read }
  }
  const asked = (seen: readonly ChatFrame[]) => seen.find((e) => e.kind === "ask")

  it.effect(`${where}: replay only reasoning signed under the current prefix and history window`, () =>
    Effect.gen(function* () {
      const m = scripted((_, n) => ({
        text: "OK",
        reasoning: `thought ${n}`,
        reasoningMetadata: { compat: { signature: `sig-${n}` } },
      }))
      const { S, setAuthor } = session({ mode: "agent" }, { ...m.model, reasoningBack: true })
      const signatures = (n: number) => JSON.stringify(m.asked[n].prompt).match(/sig-\d+/g) ?? []
      yield* send(S, "字".repeat(5000))
      setAuthor({ userAdditions: "Keep it short." })
      yield* send(S, "Two")
      assert.deepEqual(signatures(1), [])
      assert.match(fakeText(m.asked[1].prompt[0]), /Keep it short\./)
      assert.equal(node(S, 1).run?.systemPromptPreview, "Keep it short.")
      setAuthor({ userAdditions: "Keep it short.", permission: "admin" })
      yield* send(S, "Three")
      assert.deepEqual(signatures(2), ["sig-1"])
      S.patchSettings({ window: { ceiling: 1000 } })
      yield* send(S, "Four")
      assert.deepEqual(signatures(3), [])
      assert.ok(m.asked[3].prompt.some((p) => fakeText(p) === "Three"))
      yield* send(S, "Five")
      assert.deepEqual(signatures(4), ["sig-3"])
      setAuthor({ userAdditions: "Keep it long." })
      yield* send(S, "Six")
      assert.deepEqual(signatures(5), [])
      assert.match(JSON.stringify(node(S, 0).steps), /sig-0/)
    }),
  )

  it.effect(`${where}: a tool defect settles the node and permits the next turn`, () =>
    Effect.gen(function* () {
      const m = scripted((_, n) => (n === 0 ? call("docs_broken", {}, "bad") : { text: "OK" }))
      const { S } = session({ mode: "agent" }, m.model)
      const result = yield* Effect.exit(send(S, "Test"))
      assert.equal(result._tag, "Failure")
      assert.equal(node(S, 0).status, "failed")
      yield* send(S, "Next")
      assert.equal(node(S, 1).status, "generated")
    }),
  )

  it.effect(`${where}: the manual searched, then the answer; each step's request filed as a call of the node`, () =>
    Effect.gen(function* () {
      const m = scripted((_, n) => ({
        ...(n === 0 ? call("docs_search", { query: "hat", limit: 2 }, "s1") : { text: "A hat wears its slots." }),
        usage: { input: 10, output: 4, reasoning: 1, cacheRead: 2, cacheWrite: 3 },
      }))
      const { S, calls } = session({ mode: "agent" }, m.model)
      yield* send(S, "What is a hat?")
      const t = node(S, 0)
      const [searched] = facts(t)
      assert.deepEqual(
        [t.status, prose(t), searched.name, searched.status],
        ["generated", "A hat wears its slots.", "docs_search", "completed"],
      )
      assert.ok(searched.output?.storage === "inline")
      assert.ok((searched.output.value as { hits: unknown[] }).hits.length > 0)
      assert.ok(t.run?.activeTools?.includes("docs_search") && t.run.activeTools.includes("read_output"))
      // the second request read the search back; each request is a call of the node, by its step
      assert.match(resultText(m.asked[1], "s1"), /"hits"/)
      assert.deepEqual(
        calls().map((c) => [c.phase, c.step, c.finishReason]),
        [
          ["chat", 0, "tool-calls"],
          ["chat", 1, "stop"],
        ],
      )
      assert.ok(calls()[0].window)
      assert.deepEqual(t.stats, {
        lastStepInputTokens: 15,
        waitMs: 0,
        steps: 2,
        ms: calls()[0].ms + calls()[1].ms,
        usage: { input: 30, output: 8, reasoning: 2, cacheRead: 4, cacheWrite: 6 },
      })
      assert.match(fakeText(m.asked[0].prompt[0]), /docs_search/)
      assert.match(fakeText(m.asked[0].prompt[0]), /card-author/)
    }),
  )

  it.live(`${where}: a write the scope asks about: approved, denied, asked of nobody, open across a detach`, () =>
    Effect.gen(function* () {
      // each turn stamps once, then says what the stamp answered
      const m = scripted((o, n) =>
        o.prompt.at(-1)?.role === "user"
          ? call("cards_stamp", { mark: `m${n}` }, `c${n}`)
          : { text: `said ${resultText(o, `c${n - 1}`)}` },
      )
      const { S, stamped } = session({ mode: "agent" }, m.model)
      const { gate, read } = gated(S)

      // approved: the question carries the op, why, and the input
      const yes = read(gate.begin(S.command({ kind: "send", input: { text: "Stamp it." } }), { answers: true }))
      yield* until("asked", () => !!asked(yes.seen))
      const q = asked(yes.seen)!
      assert.ok(q.kind === "ask")
      assert.deepEqual(q.question, {
        kind: "approval",
        toolCallId: "c0",
        op: "cards.stamp",
        title: "Stamp a card",
        because: "mutatesAsset",
        input: { mark: "m0" },
      })
      assert.equal(gate.answer(q.ask, { kind: "approval", approve: true }, q.runId), true)
      yield* yes.done
      assert.deepEqual([facts(node(S, 0))[0].status, stamped], ["completed", ["m0"]])

      // denied: the model reads the refusal and answers
      const no = read(gate.begin(S.command({ kind: "send", input: { text: "Again." } }), { answers: true }))
      yield* until("asked", () => !!asked(no.seen))
      const q2 = asked(no.seen)!
      assert.ok(q2.kind === "ask")
      gate.answer(q2.ask, { kind: "approval", approve: false, feedback: "player said no" }, q2.runId)
      yield* no.done
      const denied = facts(node(S, 1))[0]
      assert.deepEqual([denied.status, denied.error?.code, stamped], ["denied", "denied", ["m0"]])
      assert.match(prose(node(S, 1)), /said .*player said no/)

      // asked with nobody who answers subscribed: refused at once
      const headless = read(gate.begin(S.command({ kind: "send", input: { text: "Once more." } })))
      yield* headless.done
      assert.deepEqual([facts(node(S, 2))[0].status, asked(headless.seen)], ["denied", undefined])

      // open while the player's stream drops: the next attach carries it, and its answer reaches the run
      const dropped = read(gate.begin(S.command({ kind: "send", input: { text: "Last." } }), { answers: true }))
      // Questions travel through the gate directly. The tool-start frame arrives through the model stream.
      yield* until(
        "asked and running",
        () => !!asked(dropped.seen) && dropped.seen.some((e) => e.kind === "tool-start"),
      )
      yield* Fiber.interrupt(dropped.fiber)
      yield* tick
      const back = gate.attach({ answers: true })!
      assert.equal(back.asks.length, 1)
      const view = back.snapshot
      assert.deepEqual(
        view.turn?.steps[0].parts.flatMap((p) => (p.type === "tool-call" ? [p.call.status] : [])),
        ["awaiting_input"],
      )
      const resumed = read(back.events)
      gate.answer(back.asks[0].ask, { kind: "approval", approve: true }, back.runId!)
      yield* resumed.done
      assert.deepEqual([node(S, 3).status, facts(node(S, 3))[0].status, stamped.length], ["generated", "completed", 2])
      assert.ok(stamped.includes("m0"))
      yield* gate.close
    }),
  )

  it.live(`${where}: a bare denial stops before another model request`, () =>
    Effect.gen(function* () {
      const m = scripted((_, n) => call("cards_stamp", { mark: `m${n}` }, `c${n}`))
      const { S } = session({ mode: "agent" }, m.model)
      const { gate, read } = gated(S)
      const run = read(gate.begin(S.command({ kind: "send", input: { text: "Stamp it." } }), { answers: true }))

      yield* until("approval asked", () => !!asked(run.seen))
      const q = asked(run.seen)!
      assert.ok(q.kind === "ask")
      gate.answer(q.ask, { kind: "approval", approve: false }, q.runId)
      yield* run.done

      assert.equal(node(S, 0).status, "stopped")
      assert.equal(facts(node(S, 0))[0].status, "denied")
      assert.equal(m.asked.length, 1)
      yield* gate.close
    }),
  )

  it.effect(`${where}: the scope lowered between two steps binds the second`, () =>
    Effect.gen(function* () {
      const m = scripted((_, n) => {
        if (n === 1) opened.setAuthor({})
        return n === 0
          ? call("cards_stamp", { mark: "a" }, "a")
          : n === 1
            ? call("cards_stamp", { mark: "b" }, "b")
            : { text: "Done." }
      })
      const opened = session({ mode: "agent" }, m.model, { permission: "admin" })
      const { S } = opened
      const { gate, read } = gated(S)
      const run = read(gate.begin(S.command({ kind: "send", input: { text: "Stamp twice." } }), { answers: true }))
      yield* until("second stamp asks once Author's permission is lowered", () => !!asked(run.seen))
      const q = asked(run.seen)
      assert.ok(q && q.kind === "ask")
      gate.answer(q.ask, { kind: "approval", approve: false, feedback: "player declined the second stamp" }, q.runId)
      yield* run.done
      assert.deepEqual(
        facts(node(S, 0)).map((f) => [f.input, f.status]),
        [
          [{ mark: "a" }, "completed"],
          [{ mark: "b" }, "denied"],
        ],
      )
      assert.deepEqual(opened.stamped, ["a"])
      assert.match(resultText(m.asked[2], "b"), /declined|denied|confirm|approval/i)
      const prefix = (o: FakeCall) => JSON.stringify([o.tools, o.prompt.filter((p) => p.role === "system")])
      assert.equal(prefix(m.asked[0]), prefix(m.asked[2]))
      const instructions = fakeText(m.asked[0].prompt[0])
      assert.match(instructions, /skill\/card-author/)
      yield* gate.close
      assert.match(instructions, /code_run/)
      assert.doesNotMatch(instructions, /admin|readonly|workspace/)
      assert.equal(node(S, 0).run?.systemPromptPreview, undefined)
    }),
  )

  it.live(`${where}: a question queued behind a call that outlives its grant is never asked`, () =>
    Effect.gen(function* () {
      const items = [{ id: "tone", question: "Which tone?", options: [{ id: "warm", label: "Warm" }] }]
      const m = scripted((_, n) =>
        n === 0
          ? {
              text: "",
              toolCalls: [
                { name: "cards_stamp", input: { mark: "a" }, id: "a" },
                { name: "ask_user", input: { items }, id: "q" },
              ],
            }
          : { text: "Done." },
      )
      const opened = session({ mode: "agent" }, m.model)
      const { gate, read } = gated(opened.S)
      const run = read(gate.begin(opened.S.command({ kind: "send", input: { text: "Go." } }), { answers: true }))
      yield* until("the stamp asks", () => !!asked(run.seen))
      const q = asked(run.seen)!
      assert.ok(q.kind === "ask" && q.question.kind === "approval")
      // the player allows the stamp, and by then the question's own grant is gone
      const stamped = opened.stamped.push.bind(opened.stamped)
      opened.stamped.push = (...marks) => (opened.setAuthor({ packs: { workshop: false } }), stamped(...marks))
      gate.answer(q.ask, { kind: "approval", approve: true }, q.runId)
      yield* run.done
      assert.equal(run.seen.filter((e) => e.kind === "ask").length, 1)
      assert.match(resultText(m.asked[1], "a"), /"stamped":"a"/)
      assert.match(resultText(m.asked[1], "q"), /unavailable/)
      yield* gate.close
    }),
  )

  it.effect(
    `${where}: a 100 KB output is kept whole by hash with its node and paged back, now and in a later turn`,
    () =>
      Effect.gen(function* () {
        let hash = ""
        const m = scripted((o, n) => {
          if (n === 0) return call("docs_dump", {}, "d")
          if (n === 1) {
            hash = /kept whole as blob ([0-9a-f]{64})/.exec(resultText(o, "d"))?.[1] ?? ""
            return call("read_output", { hash }, "p1")
          }
          if (n === 2) {
            const page = JSON.parse(resultText(o, "p1")) as { value: { nextOffset: number } }
            return call("read_output", { hash, offset: page.value.nextOffset }, "p2")
          }
          if (n === 3) return { text: "Read two pages." }
          if (n === 4) return call("read_output", { hash, offset: 0 }, "p3")
          return { text: "Still there." }
        })
        const { S, store } = session({ mode: "agent" }, m.model)
        yield* send(S, "Dump and read.")
        const [dumped, p1, p2] = facts(node(S, 0))
        assert.ok(dumped.output?.storage === "blob")
        assert.deepEqual(
          [dumped.output.hash, dumped.output.byteLength, hash],
          [hashUtf8(BIG), new Blob([BIG]).size, hashUtf8(BIG)],
        )
        // the model read the excerpt and a pointer, never the whole
        const envelope = resultText(m.asked[1], "d")
        assert.ok(envelope.length < 6000 && !envelope.includes(BIG))
        // the pages are the text, each inline, the first ending where the second starts
        const page = (f: ChatToolCallFact) =>
          (f.output?.storage === "inline" ? f.output.value : null) as {
            text: string
            offset: number
            nextOffset?: number
          }
        assert.equal(page(p1).text + page(p2).text, BIG.slice(0, page(p2).nextOffset))
        assert.equal(page(p2).offset, page(p1).nextOffset)
        // filed with the node that names it
        assert.equal(store.readBlobs([dumped.output.hash]).get(dumped.output.hash), BIG)
        // a later turn pages it back from the store
        yield* send(S, "Read it again.")
        const [p3] = facts(node(S, 1))
        assert.equal(page(p3).text, BIG.slice(0, page(p3).nextOffset))
      }),
  )

  it.live(`${where}: a Stop while a tool runs ends the turn stopped, the call aborted, nothing asked after`, () =>
    Effect.gen(function* () {
      const m = scripted(() => call("docs_hold", {}, "h"))
      const { S, started } = session({ mode: "agent" }, m.model)
      const { signal, stop } = makeRunSignal<ChatQuestion, ChatAnswer>()
      const fiber = yield* Effect.forkChild(send(S, "Wait.", signal))
      yield* Deferred.await(started)
      stop()
      yield* Fiber.join(fiber)
      const t = node(S, 0)
      assert.deepEqual(
        [t.status, facts(t).map((f) => [f.status, f.error?.message]), m.asked.length],
        ["stopped", [["aborted", "the run was stopped"]], 1],
      )
    }),
  )

  it.effect(`${where}: a branch switch runs no tool again; the past goes back in the bytes the loop sent`, () =>
    Effect.gen(function* () {
      const m = scripted((o, n) => (n === 0 ? call("cards_stamp", { mark: "once" }, "s") : { text: `turn ${n}` }))
      const { S, stamped } = session({ mode: "agent" }, m.model, { permission: "admin" })
      const perform = (command: Parameters<ChatSession["perform"]>[0]) =>
        Stream.runDrain(S.perform(command, makeRunSignal<ChatQuestion, ChatAnswer>().signal))
      yield* send(S, "Stamp.")
      yield* send(S, "Next.")
      // a second branch under the stamp's turn, then back to the first and on from it
      yield* perform({ kind: "send", parent: NodeId.make(0), input: { text: "Elsewhere." } })
      yield* perform({ kind: "checkout", node: NodeId.make(1) })
      yield* send(S, "Back.")
      assert.deepEqual(
        [stamped, node(S, 2).parent, node(S, 3).parent, S.log.head],
        [["once"], NodeId.make(0), NodeId.make(1), NodeId.make(3)],
      )
      // the stamp's call and result, as the loop sent them in the turn's own second step, open the later request too
      const inTurn = JSON.stringify(m.asked[1].prompt.slice(1))
      const later = JSON.stringify(m.asked.at(-1)!.prompt.slice(1, m.asked[1].prompt.length))
      assert.equal(later, inTurn)
      assert.deepEqual(
        m.asked
          .at(-1)!
          .prompt.map((p) => [p.role, fakeText(p)])
          .slice(-3),
        [
          ["user", "Next."],
          ["assistant", "turn 2"],
          ["user", "Back."],
        ],
      )
    }),
  )
}
