import { it } from "@effect/vitest"
import { fake, loopTool } from "@effect-tavern/provider"
import { Schema } from "effect"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { TurnSignalRef } from "../src/capabilities/env.ts"
import { routeModels } from "../src/capabilities/router.ts"
import { callsFor } from "../src/pipeline/calls.ts"
import { makeBlockedBackoff } from "../src/pipeline/backoff.ts"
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

it.effect("native calls report Agent steps, completion output, usage and the sent prompt", () =>
  Effect.gen(function* () {
    const events: unknown[] = []
    const emit = Object.assign((event: unknown) => Effect.sync(() => events.push(event)), {
      observe: () => () => undefined,
      stopped: () => false,
    })
    const commit = loopTool(Schema.Struct({ value: Schema.String }), "commit", (input) =>
      Effect.succeed({ ok: true as const, value: input.value }),
    )
    const finalize = loopTool(Schema.Struct({ value: Schema.String }), "finalize", (input) =>
      Effect.succeed({ ok: true as const, value: input.value }),
    )
    let step = 0
    const calls = callsFor(
      {
        model: () =>
          fake(() =>
            step++ === 0
              ? {
                  text: "",
                  usage: { input: 13, output: 4 },
                  toolCalls: [{ name: "commit", input: { value: "provisional" }, id: "commit-1" }],
                }
              : {
                  text: "",
                  usage: { input: 7, output: 2 },
                  toolCalls: [{ name: "finalize", input: { value: "done" }, id: "final-1" }],
                },
          ),
      },
      makeBlockedBackoff(),
    )
    const result = yield* calls.native(emit, "record", () => [{ role: "user", content: "work" }], {
      tools: { commit, finalize },
      completion: {
        kind: "tool",
        tool: "commit",
        explorationSteps: 1,
        isComplete: (result): result is Extract<typeof result, { ok: true }> => result.ok && result.value === "done",
        also: { tool: "finalize", when: (value) => value === "done" },
      },
      budget: { maxSteps: 2 },
    })
    assert.equal(result.status, "completed")
    const call = events.find(
      (event) => typeof event === "object" && event !== null && "kind" in event && event.kind === "call",
    ) as
      | {
          msgs: unknown[]
          out: { trace: { index: number; calls: { name: string; status: string }[] }[] }
          usage: { input: number; output: number }
        }
      | undefined
    assert.ok(call)
    assert.match(JSON.stringify(call.msgs), /work/)
    assert.deepEqual(
      call.out.trace.map((step) => step.index),
      [0, 1],
    )
    assert.deepEqual(
      call.out.trace[0]?.calls.map((tool) => [tool.name, tool.status]),
      [["commit", "completed"]],
    )
    assert.deepEqual(
      call.out.trace[1]?.calls.map((tool) => [tool.name, tool.status]),
      [["finalize", "completed"]],
    )
    assert.deepEqual([call.usage.input, call.usage.output], [20, 6])
  }),
)
