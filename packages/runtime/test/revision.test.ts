import { committed, laid } from "../support/perform.ts"
import { fake } from "@effect-tavern/provider"
import { Cause, Effect, Exit, Stream } from "effect"
import assert from "node:assert/strict"
import { describe, it } from "vite-plus/test"
import type { Card } from "../src/card.ts"
import { CardId, NodeId } from "../src/ids.ts"
import { Rejected } from "../src/rejected.ts"
import { checkRevision, revisionClock, StaleRevision } from "../src/revision.ts"
import { commandAt, decodeCommand } from "../src/session-command.ts"
import { makeSession, type SessionCommand } from "../src/session.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const card: Card = {
  id: CardId.make("revision"),
  title: "Revision",
  fiction: [{ id: "base", text: "A counter on a shelf." }],
  greetings: [{ text: "The counter reads zero." }],
  lore: [],
  guard: [],
  state: {
    schema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
    initial: { n: 0 },
  },
  logic: `export function act(state, action) { return { state: { n: state.n + 1 } } }`,
}
const model = fake((o) => {
  const doc = readStage(o)
  return doc.phase === "narrate" ? { text: "It ticks." } : defaultAnswer(doc)
})
const session = () =>
  makeSession({
    card,
    rows: () => plain,
    model: () => model,
    preparePure: bunPreparePure,
    revision: revisionClock("t"),
  })
const run = (S: ReturnType<typeof session>, c: SessionCommand) => Effect.runPromiseExit(Stream.runCollect(S.perform(c)))

describe("a story's revision", () => {
  it("moves with every change a reader paints from, and each change carries the revision its commit left", async () => {
    const S = session()
    assert.equal(S.revision(), "t.0")
    const greeted = laid(S, card.greetings[0])
    assert.equal(greeted.revision, "t.1")
    const root = greeted.node!.id
    const acted = committed(S.perform({ kind: "act", node: root, action: { type: "tick" } }))
    assert.equal(acted.revision, "t.2")
    const noted = committed(S.perform({ kind: "setNote", node: root, key: "k", summary: "s", body: "b" }))
    assert.equal(noted.revision, "t.3")
    assert.equal(S.revision(), "t.3")
    // the head to where it already is: nothing moved
    await run(S, { kind: "checkout", node: root })
    assert.equal(S.revision(), "t.3")
    await run(S, { kind: "checkout", node: null })
    assert.equal(S.revision(), "t.4")
  })

  it("refuses a command decided on a revision the story has moved past, before anything runs", async () => {
    const S = session()
    const root = laid(S, card.greetings[0]).node!.id
    const seen = S.revision()
    committed(S.perform({ kind: "act", node: root, action: { type: "tick" } }))
    const before = S.timeline()
    const exit = await run(S, { kind: "act", node: root, action: { type: "tick" }, expectedRevision: seen })
    assert.ok(Exit.isFailure(exit))
    const error = Cause.squash(exit.cause)
    assert.ok(error instanceof StaleRevision)
    assert.equal(error.revision, S.revision())
    assert.equal(error.code, "stale-revision")
    assert.deepEqual(S.timeline(), before)
    // decided on the current one, it runs
    assert.ok(
      Exit.isSuccess(
        await run(S, { kind: "act", node: root, action: { type: "tick" }, expectedRevision: S.revision() }),
      ),
    )
    assert.equal((S.node(root).state as { n: number }).n, 2)
  })

  it("is the gate of the story's one write: no member beside perform writes, and a laid node passes it too", () => {
    const S = session()
    assert.equal("greet" in S, false)
    const seen = S.revision()
    const root = laid(S, card.greetings[0]).node!.id
    assert.throws(
      () => committed(S.perform({ kind: "lay", greeting: { text: "Late." }, parent: root, expectedRevision: seen })),
      StaleRevision,
    )
    assert.throws(() => laid(S, { text: "Nowhere." }, NodeId.make(9)), Rejected)
    assert.equal(S.log.nodes.size, 1)
  })

  it("checks a named revision and lets an unsaid one through", () => {
    assert.doesNotThrow(() => checkRevision("a.1", undefined))
    assert.doesNotThrow(() => checkRevision("a.1", "a.1"))
    assert.throws(
      () => checkRevision("a.2", "a.1"),
      (e) => e instanceof StaleRevision && e.revision === "a.2",
    )
    // a new holder's clock never answers to an older one's tokens
    assert.notEqual(revisionClock().now(), revisionClock().now())
  })
})

describe("the one mapping from a caller's command to the story's", () => {
  const head = NodeId.make(4)
  it("reads an unsaid node as the head, and leaves a named one, a checkout and an advance as they are", () => {
    assert.deepEqual(commandAt(decodeCommand({ kind: "act", action: { type: "x" } }), head), {
      kind: "act",
      action: { type: "x" },
      node: head,
    })
    assert.deepEqual(commandAt(decodeCommand({ kind: "swipe", node: 2 }), head), { kind: "swipe", node: 2 })
    assert.deepEqual(commandAt(decodeCommand({ kind: "runStage", stage: "theater", product: "p" }), head), {
      kind: "runStage",
      stage: "theater",
      product: "p",
      node: head,
    })
    assert.deepEqual(commandAt(decodeCommand({ kind: "checkout", node: null }), head), { kind: "checkout", node: null })
    assert.deepEqual(commandAt(decodeCommand({ kind: "advance", expectedRevision: "r.1" }), null), {
      kind: "advance",
      expectedRevision: "r.1",
    })
  })
  it("refuses a command that needs a node on a story with none", () => {
    assert.throws(() => commandAt(decodeCommand({ kind: "setField", patches: [] }), null), Rejected)
  })
  it("refuses a checkout that names no place, and an empty revision", () => {
    assert.throws(() => decodeCommand({ kind: "checkout" }))
    assert.throws(() => decodeCommand({ kind: "advance", expectedRevision: "" }))
  })
})

describe("what the background writes", () => {
  it("is counted apart from the revision, and names the nodes to read again since any count before it", () => {
    const clock = revisionClock("t")
    const [a, b] = [NodeId.make(1), NodeId.make(2)]
    const opened = clock.content.now()
    const revision = clock.now()
    clock.touch([a])
    const first = clock.content.now()
    clock.touch([b])
    clock.touch([a])
    assert.ok(opened < first && first < clock.content.now())
    assert.equal(clock.now(), revision)
    assert.deepEqual(clock.content.since(opened), [a, b])
    assert.deepEqual(clock.content.since(clock.content.now() - 1), [a])
    assert.deepEqual(clock.content.since(clock.content.now()), [])
    clock.tick()
    assert.deepEqual(clock.content.since(clock.content.now()), [], "a command says its own")
    for (const at of [opened - 1, Number.NaN]) assert.equal(clock.content.since(at), undefined)
  })
})
