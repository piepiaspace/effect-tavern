import assert from "node:assert/strict"
import { fake, type BoundDecision } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import { NodeId, ProductId } from "../src/ids.ts"
import { makeBlockedBackoff } from "../src/pipeline/backoff.ts"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { defaultAnswer, readStage, safetyBlocked } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const path = (...ids: number[]) => ids.map((id) => ({ id: NodeId.make(id) }))

test("a branch cools down after two blocked turns in a row, for five, then one probe decides", () => {
  const b = makeBlockedBackoff()
  b.note(NodeId.make(1), "c", "blocked")
  assert.equal(b.cooling(path(0, 1), "c"), false)
  b.note(NodeId.make(3), "c", "blocked") // node 2 asked nothing: it neither counts nor breaks the row
  assert.equal(b.cooling(path(0, 1, 2, 3), "c"), true)
  assert.equal(b.cooling(path(0, 1, 2), "c"), false, "a sibling of 3 keeps its own count")
  assert.equal(b.cooling(path(0, 1, 2, 3), "other"), false, "another connection starts afresh")

  const ids = [0, 1, 2, 3]
  for (const id of [4, 5, 6, 7, 8]) {
    assert.equal(b.cooling(path(...ids), "c"), true)
    b.note(NodeId.make(id), "c", "skipped")
    ids.push(id)
  }
  assert.equal(b.cooling(path(...ids), "c"), false)
  b.note(NodeId.make(9), "c", "blocked")
  assert.equal(b.cooling(path(...ids, 9), "c"), true)
  b.begin(NodeId.make(9))
  b.note(NodeId.make(9), "c", "passed")
  assert.equal(b.cooling(path(...ids, 9), "c"), false)
})

test("a turn with one blocked probe is blocked whatever its others say", () => {
  const b = makeBlockedBackoff()
  for (const id of [1, 2])
    for (const mark of ["passed", "blocked", "passed"] as const) b.note(NodeId.make(id), "c", mark)
  assert.equal(b.cooling(path(1, 2), "c"), true)
})

test("a session stops sending a blocked branch's scenes to the native model, and says so in the trace", async () => {
  let connection = "one"
  let sent = 0
  const decision = (): BoundDecision => ({
    mode: "native",
    modelId: "m",
    connection,
    decide: () => {
      sent++
      return Effect.fail(safetyBlocked())
    },
  })
  const S = makeSession({
    card: {
      ...chat,
      lore: [],
      theaters: [{ id: ProductId.make("aside"), text: "aside", on: true, judge: "is it night?" }],
    },
    rows: () => ({}),
    model: () => fake((o) => defaultAnswer(readStage(o), { aside: "an aside" })),
    decision,
  })
  const turn = async (parent: NodeId) => {
    sent = 0
    const calls: Extract<Event, { kind: "call" }>[] = []
    const node = await Effect.runPromise(
      outcome(
        S.act(parent, { text: "go on" }).pipe(
          Stream.tap((e) =>
            Effect.sync(() => {
              if (e.kind === "call" && e.via) calls.push(e)
            }),
          ),
        ),
      ),
    )
    assert.equal(node.theaters["aside"], "an aside", "an unasked judge generates, as a blocked one does")
    return { id: node.id, sent, errors: calls.map((c) => (c.out as { error?: string }).error) }
  }
  const root = S.greet({ text: "Dusk." }).node!.id
  const one = await turn(root)
  const two = await turn(one.id)
  assert.deepEqual([one.sent, two.sent], [1, 1])
  const three = await turn(two.id)
  assert.deepEqual([three.sent, three.errors], [0, ["backoff:blocked"]])
  assert.equal((await turn(root)).sent, 1, "a sibling branch still asks")
  connection = "two"
  assert.equal((await turn(three.id)).sent, 1, "another connection asks at once")
})
