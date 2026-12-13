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
        S.act(parent, { text: "go on" }).pipe(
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
  return { at, turn, root: S.greet({ text: "Dusk." }).node!.id }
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
  const { turn, root } = refused({
    lore: [{ id: "a", title: "Harbor", layers: ["Fog."], unlock: { all: [] }, offer: { any: [] } }],
  })
  const one = await turn(root)
  assert.equal(one.sent, 1)
  assert.deepEqual(one.probes, [
    ["lookup", "blocked:safety"],
    ["record", "backoff:blocked"],
  ])
})
