// Observing a free chat (chat-observe.ts) and what a request makes of it (chat-observations.ts, chat-request.ts): what a
// stretch is and what of it is read, that nothing is told while its turns still stand in the window or on another branch,
// that it changes the prefix signed reasoning is held to, and that a run in flight never hears of it.
import { it } from "@effect/vitest"
import { fake, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { zoneOf } from "@effect-tavern/provider/src/cache.ts"
import { Effect, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import { OBSERVATION_BUDGET_TOKENS } from "../src/budget.ts"
import { ChatTurn, type ChatRunSnapshot, type ChatStepFact } from "../src/chat.ts"
import { askObservation, observationSlice } from "../src/chat-observe.ts"
import { chatRequest, turnTokens } from "../src/chat-request.ts"
import { makeChatSession } from "../src/chat-session.ts"
import { createChatStore } from "../src/chat-store.ts"
import { ModelId, NodeId, ProviderId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { tokens } from "../src/tokens.ts"

const id = (n: number) => NodeId.make(n)
const run: ChatRunSnapshot = {
  mode: "playground",
  provider: ProviderId.make("p"),
  model: ModelId.make("m"),
  format: "anthropic",
  hasSystemPrompt: true,
  windowCeiling: null,
}
const said = (text: string): ChatStepFact => ({ parts: [{ type: "text", text }] })
/** A turn whose reply weighs about `weight` tokens. */
const turn = (n: number, weight: number, extra: Partial<ChatTurn> = {}): ChatTurn => ({
  id: id(n),
  parent: n === 0 ? null : id(n - 1),
  input: { text: `line ${n}` },
  status: "generated",
  run,
  steps: [said(`reply ${n} ${"雪".repeat(Math.round(weight / 1.25))}`)],
  ...extra,
})
const logOf = (nodes: readonly ChatTurn[]) => Log.of({ nodes, head: nodes.at(-1)!.id })
const ids = (turns: readonly ChatTurn[] | undefined) => turns?.map((t) => Number(t.id))
const observed = (text: string, ...nodeIds: number[]) => ({ observation: { text, nodeIds: nodeIds.map((n) => id(n)) } })
const request = (path: readonly ChatTurn[], ceiling: number | null, systemPrompt: string | undefined = "Head.") =>
  chatRequest({
    path,
    ceiling,
    run,
    systemPrompt,
    input: { text: "Now." },
    format: "anthropic",
    reasoningBack: true,
  })
const texts = (path: readonly ChatTurn[], ceiling: number | null) =>
  request(path, ceiling).messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
const told = (path: readonly ChatTurn[], ceiling: number | null) =>
  texts(path, ceiling).filter((t) => t.startsWith("<observations>"))

/** What a model asked to observe `slice` was sent. */
const asking = (slice: Parameters<typeof askObservation>[1], reply: FakeReply = { text: '{"observation":""}' }) =>
  Effect.gen(function* () {
    const asked: FakeCall[] = []
    const model = fake((o) => (asked.push(o), reply))
    const text = yield* askObservation(model, slice)
    return { text, said: asked[0].prompt.map(fakeText).join("\n"), call: asked[0] }
  })

it("a stretch is due once 16,000 tokens are unread or its first turn has left the window, whole turns within 32,000", () => {
  const short = [turn(0, 7_000), turn(1, 7_000)]
  assert.equal(observationSlice(logOf(short), id(1), null), undefined)
  const long = [...short, turn(2, 7_000)]
  assert.deepEqual(ids(observationSlice(logOf(long), id(2), null)?.turns), [0, 1, 2])
  const five = Array.from({ length: 6 }, (_, n) => turn(n, 7_000))
  assert.deepEqual(ids(observationSlice(logOf(five), id(5), null)?.turns), [0, 1, 2, 3])

  // out of the window with little unread: only what is out is read, so it can be told at once
  const small = Array.from({ length: 5 }, (_, n) => turn(n, 2_000))
  const slice = observationSlice(logOf(small), id(4), 7_000)!
  const kept = 5 - request(small, 7_000).window.cut.outside
  assert.deepEqual(ids(slice.turns), ids(small.slice(0, 5 - kept)))
  assert.ok(kept > 0 && slice.turns.length > 0)
  const after = small.map((t) => (t.id === slice.anchor ? { ...t, ...observed("Kept.", ...ids(slice.turns)!) } : t))
  assert.equal(told(after, 7_000).length, 1)

  // read once: an empty answer moves the mark as a full one does
  const empty = small.map((t) => (t.id === slice.anchor ? { ...t, ...observed("", ...ids(slice.turns)!) } : t))
  assert.equal(observationSlice(logOf(empty), id(4), 7_000), undefined)
  assert.deepEqual(told(empty, 7_000), [])

  // a failed try waits for 8,000 more
  const failed = observationSlice(logOf(long), id(2), null)!.unread
  assert.equal(observationSlice(logOf(long), id(2), null, failed), undefined)
  assert.ok(observationSlice(logOf([...long, turn(3, 8_500)]), id(3), null, failed))
})

it("a turn still running or waiting for an answer is never in a stretch", () => {
  for (const status of ["pending", "suspended"] as const) {
    const log = logOf([turn(0, 17_000), turn(1, 20_000, { status })])
    assert.deepEqual(ids(observationSlice(log, id(1), null)?.turns), [0])
    assert.equal(observationSlice(logOf([turn(0, 20_000, { status })]), id(0), null), undefined)
  }
})

it.effect("the model reads both sides, lines sent mid-run and what the tools did, and no reasoning", () =>
  Effect.gen(function* () {
    const steps: ChatStepFact[] = [
      {
        parts: [
          { type: "reasoning", text: "SECRET THOUGHT" },
          { type: "text", text: "Checking the card." },
          {
            type: "tool-call",
            call: {
              toolCallId: "a",
              name: "cards_validate",
              input: { id: "rainy-tavern", body: "x".repeat(9_000) },
              status: "failed",
              error: { code: "invalid", message: "state.mood: expected integer" },
            },
          },
        ],
      },
      {
        inputs: [{ mode: "steer", input: { text: "Leave the mood out." } }],
        parts: [{ type: "text", text: "Left out." }],
      },
    ]
    const log = logOf([turn(0, 17_000), turn(1, 0, { steps, status: "stopped" })])
    const { said, call, text } = yield* asking(observationSlice(log, id(1), null)!, {
      text: '{"observation":"  The user asked to leave the mood out.  "}',
    })
    for (const piece of ["line 1", "Checking the card.", "cards_validate", "rainy-tavern", "expected integer"])
      assert.ok(said.includes(piece), piece)
    assert.match(said, /<user>\nLeave the mood out\.\n<\/user>/)
    assert.match(said, /<turn reply="stopped by the user">/)
    assert.doesNotMatch(said, /SECRET THOUGHT/)
    assert.ok(!said.includes("x".repeat(500)), "a call's arguments are cut short")
    assert.equal(call.responseFormat?.type === "json" && call.responseFormat.name, "observe")
    assert.equal(call.tools, undefined)
    assert.equal(text, "The user asked to leave the mood out.")
  }),
)

it.effect("one turn of any size is read within the request's ceiling, its ends and every step kept", () =>
  Effect.gen(function* () {
    const steps = Array.from({ length: 60 }, (_, n) => said(`step ${n} opens ${"雨".repeat(3_000)} step ${n} ends`))
    const log = logOf([turn(0, 0, { input: { text: `${"长".repeat(400_000)} LAST WORDS` }, steps })])
    assert.ok(turnTokens(log.nodes.get(id(0))!) > 500_000)
    const { said: read } = yield* asking(observationSlice(log, id(0), null)!)
    assert.ok(tokens(read) < 34_000, `${tokens(read)}`)
    for (const piece of ["LAST WORDS", "step 0 opens", "step 59 ends"]) assert.ok(read.includes(piece), piece)
  }),
)

it.effect("a stretch is read with what its own branch had kept by then, and an answer that runs on is held short", () =>
  Effect.gen(function* () {
    const nodes = [
      turn(0, 100, observed("Earlier: the key is under the mat.", 0)),
      turn(1, 17_000),
      turn(2, 17_000, observed("LATER", 2)),
      turn(3, 100, { parent: id(0), ...observed("SIBLING", 3) }),
    ]
    const log = Log.of({ nodes: [nodes[0], nodes[1], nodes[3]], head: id(1) })
    const slice = observationSlice(log, id(1), null)!
    assert.deepEqual(ids(slice.path), [0, 1])
    const answer = Array.from({ length: 200 }, (_, n) => `${n} ${"word ".repeat(8)}`).join("\n")
    const { said: read, text } = yield* asking(slice, { text: JSON.stringify({ observation: answer }) })
    assert.match(read, /<recorded>\nEarlier: the key is under the mat\.\n<\/recorded>/)
    assert.doesNotMatch(read, /SIBLING|LATER/)
    assert.ok(answer.startsWith(text) && tokens(text) <= 1_024 && tokens(text) > 900)
    // broken output is a failure, not an empty answer
    yield* Effect.flip(asking(slice, { text: "nothing much" }))
  }),
)

it("what was observed is told once every turn of it is out, after the head and before the past, and moves no cut", () => {
  const plain = Array.from({ length: 6 }, (_, n) => turn(n, 2_000))
  const cut = request(plain, 7_000).window.cut
  const out = cut.outside
  assert.ok(out >= 2 && out < 6)
  const path = plain.map((t) =>
    Number(t.id) === out - 1
      ? { ...t, ...observed("Out.", ...Array.from({ length: out }, (_, n) => n)) }
      : Number(t.id) === out
        ? { ...t, ...observed("Still in the window.", out) }
        : t,
  )
  const { messages, window, thinkingPrefix } = request(path, 7_000)
  assert.deepEqual(window.cut, cut)
  assert.deepEqual(
    messages.slice(0, 3).map((m) => [m.role, zoneOf(m)]),
    [
      ["system", "static"],
      ["user", undefined],
      ["user", undefined],
    ],
  )
  const [record] = told(path, 7_000)
  assert.equal(messages[1].content, record)
  assert.match(record, /\nOut\.\n<\/observations>$/)
  assert.doesNotMatch(record, /Still in the window/)
  assert.equal(messages[2].content, `line ${out}`)
  assert.equal(messages.filter((m) => zoneOf(m) === "prefix").length, 1)
  assert.equal(zoneOf(messages.at(-2)!), "prefix")
  assert.notEqual(thinkingPrefix, request(plain, 7_000).thinkingPrefix)
  // with no ceiling every turn is still there, and nothing is told
  assert.deepEqual(told(path, null), [])
  assert.equal(request(path, null).thinkingPrefix, request(plain, null).thinkingPrefix)
})

it("a last turn past the ceiling leaves the record alone before the line, as the prefix, no tool pair split", () => {
  const call = { toolCallId: "a", name: "docs_read", input: {}, status: "completed" } as const
  const path = [
    turn(0, 100),
    turn(1, 100, observed("The two agreed on a lighthouse.", 0, 1)),
    turn(2, 9_000, { steps: [{ parts: [{ type: "tool-call", call }] }, said("雪".repeat(9_000))] }),
  ]
  const { messages, window } = request(path, 4_000)
  assert.equal(window.cut.outside, 3)
  assert.deepEqual(
    messages.map((m) => [m.role, zoneOf(m)]),
    [
      ["system", "static"],
      ["user", "prefix"],
      ["user", undefined],
    ],
  )
  assert.match(told(path, 4_000)[0], /agreed on a lighthouse/)
})

it("a forked branch is told only what its own turns hold, a stretch read twice once, the newest within the budget", () => {
  const trunk = [turn(0, 2_000), turn(1, 2_000)]
  const left = [...trunk, turn(2, 2_000, observed("The key was handed over.", 0, 1, 2)), turn(3, 9_000)]
  const right = [...trunk, turn(4, 2_000, { parent: id(1) }), turn(5, 9_000, { parent: id(4) })]
  assert.match(told(left, 4_000)[0], /key was handed over/)
  assert.deepEqual(told(right, 4_000), [])

  const again = [{ ...trunk[0], ...observed("Read apart.", 0) }, ...left.slice(1)]
  assert.doesNotMatch(told(again, 4_000)[0], /Read apart/)

  const many = Array.from({ length: 9 }, (_, n) =>
    turn(n, 2_000, observed(`<observations>${n} ${"雾".repeat(780)}`, n)),
  )
  const [record] = told([...many, turn(9, 9_000)], 4_000)
  assert.ok(tokens(record) < OBSERVATION_BUDGET_TOKENS + 100)
  assert.deepEqual(
    [...record.matchAll(/‹observations>(\d)/g)].map((m) => m[1]),
    ["5", "6", "7", "8"],
  )
})

it("a record that lands late, or changes, ends the return of reasoning signed over the old prefix", () => {
  const signed = (n: number, prefix: ChatRunSnapshot["thinkingPrefix"]) =>
    turn(n, 0, {
      run: { ...run, thinkingPrefix: prefix! },
      steps: [
        {
          parts: [
            { type: "reasoning", text: "Hm.", providerOptions: { anthropic: { signature: "s" } } },
            { type: "text", text: "Yes." },
          ],
        },
      ],
    })
  const old = [turn(0, 5_000), turn(1, 100)]
  const before = request(old, 4_000)
  const later = (record: object) => [{ ...old[0], ...record }, old[1], signed(2, before.thinkingPrefix)]
  const reasons = (path: readonly ChatTurn[]) =>
    request(path, 4_000).messages.some(
      (m) => typeof m.content !== "string" && m.content.some((p) => p.type === "reasoning"),
    )
  assert.equal(before.window.cut.outside, 1)
  assert.ok(reasons(later({})))
  assert.ok(!reasons(later(observed("A.", 0))))
  const prefix = (text: string) => request(later(observed(text, 0)), 4_000).thinkingPrefix
  assert.equal(prefix("A."), prefix("A."))
  assert.notEqual(prefix("A."), prefix("B."))
  assert.equal(prefix(""), before.thinkingPrefix)
})

it.effect("what is observed during a run waits for the next one; the revision and the run's request stay", () =>
  Effect.gen(function* () {
    const asked: FakeCall[] = []
    const nodes = [turn(0, 17_000), turn(1, 100)]
    const store = createChatStore({ log: { nodes, head: id(1) }, bodies: {}, settings: { window: { ceiling: 4_000 } } })
    let during: (() => void) | undefined
    const model = fake((o) => {
      asked.push(o)
      during?.()
      return { text: "Yes." }
    })
    const S = makeChatSession({
      store,
      models: { resolve: () => ({ pair: { provider: run.provider, model: run.model }, model }) },
    })
    const send = (text: string) => Stream.runDrain(S.perform({ kind: "send", input: { text } }))
    const slice = observationSlice(S.log, id(1), 4_000)!
    assert.deepEqual(ids(slice.turns), [0])
    const revision = S.revision()
    assert.ok(S.observe(slice, "Kept late."))
    assert.equal(S.revision(), revision)
    assert.deepEqual(Schema.decodeUnknownSync(ChatTurn)(store.read()!.nodes[0]).observation, {
      text: "Kept late.",
      nodeIds: [id(0)],
    })
    assert.ok(!S.observe(slice, "Twice."), "a stretch read before is not written over")

    let second: ReturnType<typeof observationSlice>
    during = () => {
      second = observationSlice(S.log, S.log.head!, 1)
      if (second) assert.ok(S.observe(second, "During."))
    }
    yield* send("One.")
    assert.deepEqual(ids(second?.turns), [1])
    during = undefined
    yield* send("Two.")
    const prompts = asked.map((o) => o.prompt.map(fakeText).join("\n"))
    assert.match(prompts[0], /Kept late\./)
    assert.doesNotMatch(prompts[0], /During\./)
    assert.equal(S.log.nodes.get(id(1))?.observation?.text, "During.")
    assert.equal(S.log.nodes.get(id(2))?.status, "generated")

    // a dropped anchor takes a late answer with it
    const gone = observationSlice(S.log, S.log.head!, 1)!
    S.write({ kind: "drop", node: gone.anchor })
    assert.ok(!S.observe(gone, "Orphan."))
    assert.ok(!S.log.nodes.has(gone.anchor))
  }),
)

it.effect("a run is held to what its model says it can read", () =>
  Effect.gen(function* () {
    let sent = 0
    const model = { ...fake(() => (sent++, { text: "Yes." })), contextWindow: 2_000, maxOutputTokens: 1_000 }
    const S = makeChatSession({
      models: { resolve: () => ({ pair: { provider: run.provider, model: run.model }, model }) },
    })
    const send = (text: string) => Stream.runDrain(S.perform({ kind: "send", input: { text } }))
    yield* send("Short.")
    yield* send("雪".repeat(1_000))
    const last = S.log.nodes.get(S.log.head!)!
    assert.deepEqual([sent, last.status, last.truncation], [1, "truncated", "step_input_tokens"])
    S.patchSettings({ sampling: { maxOutputTokens: 100 } })
    yield* Stream.runDrain(S.perform({ kind: "retry", node: last.id }))
    assert.equal(sent, 2, "the conversation's own cap leaves more to read")
  }),
)
