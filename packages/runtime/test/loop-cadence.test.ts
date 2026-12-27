// A tool loop's cadence (stage-execution.ts): its steps come seconds apart, so a Code Mode lookup
// called alone, outside any story, still caches each step for the next, where a single call alone writes nothing.
import { it } from "@effect/vitest"
import { IN_PROCESS } from "../src/catalog/op.ts"
import { fake, type FakeCall, type Model } from "@effect-tavern/provider"
import { Effect } from "effect"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { lookupOp } from "../src/capabilities/lookup.ts"
import { routed } from "../src/capabilities/router.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "../support/sandbox.ts"
import { chat } from "./cards/index.ts"

const entry = (id: string, body: string): Card["lore"][number] => ({
  id,
  title: body,
  layers: [body],
  unlock: { all: [] },
  offer: { any: [] },
})
// more entries than a catalog lists whole: the lookup model is asked
const card: Card = {
  ...chat,
  lore: [entry("bridge", "The bridge."), ...Array.from({ length: 257 }, (_, i) => entry(`f${i}`, "Filler."))],
  theaters: [],
}
const sandbox = { preparePure: bunPreparePure, runCodeMode: bunRunCodeModeEffect }
/** Where a request's Anthropic breakpoints stand, by message index. */
const marks = (o: FakeCall) =>
  o.prompt.flatMap((m, i) => ((m.providerOptions?.anthropic as { cacheControl?: unknown })?.cacheControl ? [i] : []))

const anthropic = (reply: Parameters<typeof fake>[0]): Model => ({ ...fake(reply), format: "anthropic" })

it.effect("a Code Mode lookup called alone caches every step for the next: a loop is never a one-shot", () =>
  Effect.gen(function* () {
    const asked: FakeCall[] = []
    const model = anthropic((o) => {
      asked.push(o)
      return asked.length === 1
        ? { text: "", toolCalls: [{ name: "code_run", input: { code: "return 1" } }] }
        : { text: "", toolCalls: [{ name: "commit", input: { deliver: [] } }] }
    })
    yield* routed(
      lookupOp.run({ execution: "agent", card, turns: [], input: { text: "What is on the bridge?" } }, IN_PROCESS),
      { model },
      sandbox,
    )
    assert.equal(asked.length, 2)
    // the first step writes its end; the second reads it back and writes its own
    assert.ok(marks(asked[0]).includes(asked[0].prompt.length - 1), JSON.stringify(marks(asked[0])))
    assert.ok(marks(asked[1]).includes(asked[0].prompt.length - 1), JSON.stringify(marks(asked[1])))
    assert.ok(marks(asked[1]).includes(asked[1].prompt.length - 1), JSON.stringify(marks(asked[1])))
  }),
)

it.effect("a direct lookup called alone is one call, and writes no cache", () =>
  Effect.gen(function* () {
    const asked: FakeCall[] = []
    const model = anthropic((o) => {
      asked.push(o)
      return { text: JSON.stringify({ deliver: [] }) }
    })
    yield* routed(
      lookupOp.run({ card, turns: [], input: { text: "What is on the bridge?" }, execution: "direct" }, IN_PROCESS),
      { model },
    )
    assert.equal(asked.length, 1)
    assert.deepEqual(marks(asked[0]), [])
  }),
)
