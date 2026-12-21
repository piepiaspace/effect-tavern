import { it } from "@effect/vitest"
import { fake } from "@effect-tavern/provider"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { TurnSignalRef } from "../src/capabilities/env.ts"
import { routeModels } from "../src/capabilities/router.ts"
import { makeSignal } from "../src/pipeline/signal.ts"

it.effect("standalone native stages inherit the turn stop before sending a request", () =>
  Effect.gen(function* () {
    const { signal, send } = makeSignal()
    const router = routeModels({ model: fake(() => assert.fail("sent after stop")) })
    send({ kind: "stop" })
    const result = yield* router
      .native("record", () => [], { tools: {}, budget: { maxSteps: 1 } })
      .pipe(Effect.provideService(TurnSignalRef, signal))
    assert.equal(result.status, "stopped")
    assert.deepEqual(result.trace, [])
  }),
)
