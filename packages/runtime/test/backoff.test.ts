import { laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { fake, type BoundDecision } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import type { Card } from "../src/card.ts"
import { NodeId, ProductId } from "../src/ids.ts"
import { makeBlockedBackoff, type BlockedBackoff } from "../src/pipeline/backoff.ts"
import { makeSession, outcome } from "../src/session.ts"
import { defaultAnswer, readStage, safetyBlocked } from "../support/script.ts"
import { chat } from "./cards/index.ts"

/** Whether a new turn after `ids` would go without its probes. */
const cooling = (b: BlockedBackoff, ids: readonly number[], connection = "c") =>
  b.cooling({ node: NodeId.make(99), path: ids.map((id) => ({ id: NodeId.make(id) })) }, connection)

test("a branch cools down after two blocked turns in a row, for five, then one probe decides", () => {
  const b = makeBlockedBackoff()
  b.note(NodeId.make(1), "c", "blocked")
  assert.equal(cooling(b, [0, 1]), false)
  b.note(NodeId.make(3), "c", "blocked") // node 2 asked nothing: it neither counts nor breaks the row
  assert.equal(cooling(b, [0, 1, 2, 3]), true)
  assert.equal(cooling(b, [0, 1, 2]), false, "a sibling of 3 keeps its own count")
  assert.equal(cooling(b, [0, 1, 2, 3], "other"), false, "another connection starts afresh")

  const ids = [0, 1, 2, 3]
  for (const id of [4, 5, 6, 7, 8]) {
    assert.equal(cooling(b, ids), true)
    b.note(NodeId.make(id), "c", "skipped")
    ids.push(id)
  }
  assert.equal(cooling(b, ids), false)
  b.note(NodeId.make(9), "c", "blocked")
  assert.equal(cooling(b, [...ids, 9]), true)
  b.begin(NodeId.make(9))
  b.note(NodeId.make(9), "c", "passed")
  assert.equal(cooling(b, [...ids, 9]), false)
})

test("a turn with one blocked probe is blocked whatever its others say", () => {
  const b = makeBlockedBackoff()
  for (const id of [1, 2])
    for (const mark of ["passed", "blocked", "passed"] as const) b.note(NodeId.make(id), "c", mark)
  assert.equal(cooling(b, [1, 2]), true)
})

test("within a turn only its own blocked probe stops the rest", () => {
  const b = makeBlockedBackoff()
  const node = NodeId.make(1)
  const rest = (connection = "c") => b.cooling({ node, path: [] }, connection)
  b.note(node, "c", "skipped")
  assert.equal(rest(), false)
  b.note(node, "c", "passed")
  assert.equal(rest(), false)
  b.note(node, "c", "blocked")
  assert.equal(rest(), true)
  assert.equal(rest("other"), false)
})

/** A story whose native decision model refuses every scene. */
const refused = (card: Partial<Card> = {}) => {
  const at = { connection: "one", sent: 0 }
  const decision = (): BoundDecision => ({
    mode: "native",
    modelId: "m",
    connection: at.connection,
    decide: () => {
      at.sent++
      return Effect.fail(safetyBlocked())
    },
  })
  const S = makeSession({
    card: {
      ...chat,
      lore: [],
      theaters: [{ id: ProductId.make("aside"), text: "aside", on: true, judge: "is it night?" }],
      ...card,
    },
    rows: () => ({}),
    model: () => fake((o) => defaultAnswer(readStage(o), { aside: "an aside" })),
    decision,
  })
  const turn = async (parent: NodeId) => {
    at.sent = 0
    const probes: [string, unknown][] = []
    const node = await Effect.runPromise(
      outcome(
        S.perform({ kind: "advance", parent: parent, input: { text: "go on" } }).pipe(
          Stream.tap((e) =>
            Effect.sync(() => {
              if (e.kind === "call" && e.via) probes.push([e.phase, (e.out as { error?: string }).error])
            }),
          ),
        ),
      ),
    )
    assert.equal(node.theaters["aside"], "an aside", "an unasked judge generates, as a blocked one does")
    return { id: node.id, sent: at.sent, probes }
  }
  return { at, turn, root: laid(S, { text: "Dusk." }).node!.id }
}

test("a session stops sending a blocked branch's scenes to the native model, and says so in the trace", async () => {
  const { at, turn, root } = refused()
  const one = await turn(root)
  const two = await turn(one.id)
  assert.deepEqual([one.sent, two.sent], [1, 1])
  const three = await turn(two.id)
  assert.deepEqual([three.sent, three.probes], [0, [["record", "backoff:blocked"]]])
  assert.equal((await turn(root)).sent, 1, "a sibling branch still asks")
  at.connection = "two"
  assert.equal((await turn(three.id)).sent, 1, "another connection asks at once")
})

test("a turn's first blocked probe stands for the rest of that turn", async () => {
  // a judged entry: lookup's pass reads the scene, so its refusal is the scene's
  const { turn, root } = refused({
    lore: [{ id: "a", title: "Harbor", layers: ["Fog."], unlock: { all: [] }, offer: { any: [] }, judge: "at sea?" }],
  })
  const one = await turn(root)
  assert.equal(one.sent, 1)
  assert.deepEqual(one.probes, [
    ["lookup", "blocked:safety"],
    ["record", "backoff:blocked"],
  ])
})

test("a lookup pass over plain entries shows no scene: its refusal is the line's own, never the branch's", async () => {
  const { turn, root } = refused({
    lore: [{ id: "a", title: "Harbor", layers: ["Fog."], unlock: { all: [] }, offer: { any: [] } }],
  })
  // refused on the line alone: the turn's scene probes still go, and the lookup is left to its model
  const one = await turn(root)
  assert.deepEqual(
    [one.sent, one.probes],
    [
      2,
      [
        ["lookup", "blocked:safety"],
        ["record", "blocked:safety"],
      ],
    ],
  )
  const two = await turn(one.id)
  assert.equal(two.sent, 2)
  // the branch cools down from its blocked scenes, never a plain pass: it is asked still, and the theater waits
  const three = await turn(two.id)
  assert.deepEqual(
    [three.sent, three.probes],
    [
      1,
      [
        ["lookup", "blocked:safety"],
        ["record", "backoff:blocked"],
      ],
    ],
  )
})

test("asked: true bypasses ancestor cooldown but never a same-node blocked mark", () => {
  const b = makeBlockedBackoff()
  b.note(NodeId.make(1), "c", "blocked")
  b.note(NodeId.make(2), "c", "blocked")
  const ancestors = [{ id: NodeId.make(1) }, { id: NodeId.make(2) }]
  assert.equal(b.cooling({ node: NodeId.make(3), path: ancestors, asked: false }, "c"), true)
  assert.equal(b.cooling({ node: NodeId.make(3), path: ancestors, asked: true }, "c"), false)
  b.note(NodeId.make(3), "c", "blocked")
  assert.equal(b.cooling({ node: NodeId.make(3), path: ancestors, asked: true }, "c"), true)
})

test("polish gate slice probe runs during cooldown without resetting it, and a blocked slice stops full-text probes on the same turn", async () => {
  let blockGate = false
  let blockFull = true
  const calls: string[] = []
  const decision = (): BoundDecision => ({
    mode: "native",
    modelId: "m",
    connection: "one",
    decide: (state, questions) => {
      const isGate = Object.keys(questions).some((k) => k.startsWith("t"))
      calls.push(isGate ? "gate" : "full")
      if (isGate && blockGate) return Effect.fail(safetyBlocked())
      if (!isGate && blockFull) return Effect.fail(safetyBlocked())
      return Effect.succeed({
        answers: Object.fromEntries(Object.keys(questions).map((k) => [k, 0.1])) as never,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      })
    },
  })
  const S = makeSession({
    card: {
      ...chat,
      lore: [],
      guard: ["Stay in character."],
      theaters: [{ id: ProductId.make("aside"), text: "aside", on: true, judge: "is it night?" }],
    },
    rows: () => ({
      pack: {
        id: "p" as never,
        name: "p",
        lexicon: [{ id: "l1", pattern: "forbidden", max: 0 }],
      },
    }),
    model: () =>
      fake((o) => {
        const doc = readStage(o)
        if (doc.phase === "narrate")
          return {
            text: `A forbidden lantern glowed by the harbor. ${"The night fog drifted slowly across the wet stone pier. ".repeat(5)}`,
          }
        return defaultAnswer(doc, { aside: "an aside" })
      }),
    decision,
  })
  const root = laid(S, { text: "Dusk." }).node!.id
  const runTurn = async (parent: NodeId) => {
    calls.length = 0
    const probes: [string, unknown][] = []
    const node = await Effect.runPromise(
      outcome(
        S.perform({ kind: "advance", parent: parent, input: { text: "go on" } }).pipe(
          Stream.tap((e) =>
            Effect.sync(() => {
              if (e.kind === "call" && e.via) probes.push([e.phase, (e.out as { error?: string }).error])
            }),
          ),
        ),
      ),
    )
    return { id: node.id, probes, sent: [...calls] }
  }

  // Turn 1 & 2: gate (slice) passes, paraJudges (full) gets blocked -> triggers branch cooldown
  const t1 = await runTurn(root)
  const t2 = await runTurn(t1.id)
  assert.deepEqual(t1.sent, ["gate", "full"])
  assert.deepEqual(t2.sent, ["gate", "full"])

  // Turn 3 (during cooldown): gate (slice) STILL runs and passes, and MUST NOT reset cooldown for full-text probes
  const t3 = await runTurn(t2.id)
  assert.deepEqual(t3.sent, ["gate"])
  assert.ok(t3.probes.some(([p, err]) => p === "polish" && err === "backoff:blocked"))
  assert.ok(t3.probes.some(([p, err]) => p === "record" && err === "backoff:blocked"))

  // Fresh sibling branch: if gate (slice) itself gets blocked, paraJudges AND theaters both skip
  blockGate = true
  blockFull = false
  const sib = await runTurn(root)
  assert.deepEqual(sib.sent, ["gate"])
  assert.deepEqual(sib.probes, [
    ["polish", "blocked:safety"],
    ["polish", "backoff:blocked"],
    ["record", "backoff:blocked"],
  ])
})

test("a blocked slice probe during an active cooldown does not extend or reset the cooldown window", async () => {
  // Unit check: halt stops same-node full-text probes (even with asked: true) without extending ancestor cooldown.
  const b = makeBlockedBackoff()
  b.note(NodeId.make(1), "c", "blocked")
  b.note(NodeId.make(2), "c", "blocked")
  const ids = [1, 2]
  for (const id of [3, 4, 5, 6, 7]) {
    const node = NodeId.make(id)
    assert.equal(b.cooling({ node, path: ids.map((n) => ({ id: NodeId.make(n) })) }, "c"), true)
    b.halt(node, "c")
    assert.equal(
      b.cooling({ node, path: ids.map((n) => ({ id: NodeId.make(n) })), asked: true }, "c"),
      true,
      "halt still blocks same-node full-text probes even when asked: true",
    )
    b.note(node, "c", "skipped")
    ids.push(id)
  }
  assert.equal(cooling(b, ids), false, "cooldown expires after COOLDOWN_TURNS despite blocked slice probes")

  // Session check: blocked polish gate (scope: "slice") on every cooldown turn still lets full-text probe run after 5 turns.
  let blockGate = false
  let blockFull = true
  const calls: string[] = []
  const decision = (): BoundDecision => ({
    mode: "native",
    modelId: "m",
    connection: "one",
    decide: (_state, questions) => {
      const isGate = Object.keys(questions).some((k) => k.startsWith("t"))
      calls.push(isGate ? "gate" : "full")
      if (isGate && blockGate) return Effect.fail(safetyBlocked())
      if (!isGate && blockFull) return Effect.fail(safetyBlocked())
      return Effect.succeed({
        answers: Object.fromEntries(Object.keys(questions).map((k) => [k, 0.1])) as never,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      })
    },
  })
  const S = makeSession({
    card: {
      ...chat,
      lore: [],
      guard: ["Stay in character."],
      theaters: [{ id: ProductId.make("aside"), text: "aside", on: true, judge: "is it night?" }],
    },
    rows: () => ({
      pack: {
        id: "p" as never,
        name: "p",
        lexicon: [{ id: "l1", pattern: "forbidden", max: 0 }],
      },
    }),
    model: () =>
      fake((o) => {
        const doc = readStage(o)
        if (doc.phase === "narrate")
          return {
            text: `A forbidden lantern glowed by the harbor. ${"The night fog drifted slowly across the wet stone pier. ".repeat(5)}`,
          }
        return defaultAnswer(doc, { aside: "an aside" })
      }),
    decision,
  })
  const root = laid(S, { text: "Dusk." }).node!.id
  const runTurn = async (parent: NodeId) => {
    calls.length = 0
    const node = await Effect.runPromise(
      outcome(S.perform({ kind: "advance", parent: parent, input: { text: "go on" } })),
    )
    return { id: node.id, sent: [...calls] }
  }

  // Turns 1 & 2: full-text probes get blocked -> enters 5-turn cooldown
  const t1 = await runTurn(root)
  const t2 = await runTurn(t1.id)
  assert.deepEqual(t1.sent, ["gate", "full"])
  assert.deepEqual(t2.sent, ["gate", "full"])

  // Turns 3..7 (5 cooldown turns): gate (slice) gets blocked on every turn, full-text probes skip
  blockGate = true
  let parent = t2.id
  for (let i = 0; i < 5; i++) {
    const t = await runTurn(parent)
    assert.deepEqual(t.sent, ["gate"])
    parent = t.id
  }

  // Turn 8: cooldown must have expired; when gate passes, full-text probes run again
  blockGate = false
  blockFull = false
  const t8 = await runTurn(parent)
  assert.deepEqual(t8.sent, ["gate", "full", "full"])
})
