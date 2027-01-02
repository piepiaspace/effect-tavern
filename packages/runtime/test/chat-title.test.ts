// A title is asked for under its work's own contract, whatever it is asked from: one request that writes no cache, at
// the lowest effort the model can run at unless the work names one.
import { it } from "@effect/vitest"
import assert from "node:assert/strict"
import { fake, type FakeCall } from "@effect-tavern/provider"
import { CallCadenceRef } from "@effect-tavern/provider/src/cache.ts"
import type { Effort } from "@effect-tavern/provider/src/effort.ts"
import { Effect, Stream } from "effect"
import { resolveAgents } from "../src/agents/index.ts"
import type { ChatAnswer, ChatQuestion } from "../src/chat-protocol.ts"
import { makeChatSession } from "../src/chat-session.ts"
import { askTitle, prepareTitle } from "../src/chat-title.ts"
import { ModelId, ProviderId } from "../src/ids.ts"
import { makeRunSignal } from "../src/run-signal.ts"
import { onWorks } from "../support/wearing.ts"

const SWEEP = "builtin:sweep"
const pair = { provider: ProviderId.make("vendor"), model: ModelId.make("main") }

it.effect("a title asked from inside a session writes no cache and runs at its work's effort", () =>
  Effect.gen(function* () {
    const asked: FakeCall[] = []
    const claude = fake((o) => (asked.push(o), { text: "The lamp" }), { format: "anthropic" })
    const model = { ...claude, effort: "high" as const }
    const S = makeChatSession({ models: { resolve: () => ({ pair, model }) } })
    yield* Stream.runDrain(
      S.perform(
        { kind: "send", input: { text: "How is the lamp?" } },
        makeRunSignal<ChatQuestion, ChatAnswer>().signal,
      ),
    )
    assert.match(JSON.stringify(asked), /cacheControl/, "the chat's own request is marked")
    const turns = [...S.log.nodes.values()]

    const titled = (effort?: Effort) =>
      Effect.gen(function* () {
        asked.length = 0
        const role = resolveAgents(effort ? { [SWEEP]: onWorks(SWEEP, { effort }) } : {})[SWEEP]
        const title = yield* askTitle(model, turns, prepareTitle(role, model)).pipe(
          Effect.provideService(CallCadenceRef, "session"),
        )
        assert.equal(title, "The lamp")
        assert.equal(asked.length, 1)
        assert.doesNotMatch(JSON.stringify(asked), /cacheControl/)
        return asked[0].providerOptions?.anthropic
      })
    const own = yield* titled()
    const named = yield* titled("low")
    assert.deepEqual(own, { thinking: { type: "disabled" } })
    assert.deepEqual(named, { thinking: { type: "adaptive", display: "summarized" }, effort: "low" })
  }),
)
