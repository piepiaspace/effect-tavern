// A model may think in silence for as long as it likes: with nothing configured, no clock of ours is on a request. On the
// virtual clock, every way a model is asked waits an hour before the first word and twenty minutes in the middle of it, at
// every effort, and still lands. What does end a wait: the player's Stop, at once; and a clock a caller set of its own
// accord, to the millisecond.
import { it } from "@effect/vitest"
import {
  fake,
  object,
  streamed,
  text,
  type FakeCall,
  type FakeReply,
  type Format,
  type Model,
} from "@effect-tavern/provider"
import { Effect, Exit, Fiber, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import assert from "node:assert/strict"
import { providerStep, runAgent } from "../src/agent-core/index.ts"
import type { ChatTurn } from "../src/chat.ts"
import { chatTurnProse } from "../src/chat.ts"
import type { ChatAnswer, ChatQuestion } from "../src/chat-protocol.ts"
import { askTitle, prepareTitle } from "../src/chat-title.ts"
import { makeChatSession } from "../src/chat-session.ts"
import { resolveAgents } from "../src/agents/index.ts"
import type { AgentDeltas } from "../src/agents/definition.ts"
import { ModelId, NodeId, ProviderId } from "../src/ids.ts"
import { prose } from "../src/journal.ts"
import { makeRunGate } from "../src/run-gate.ts"
import { makeRunSignal } from "../src/run-signal.ts"
import { makeSession, outcome } from "../src/session.ts"
import { chat } from "./cards/index.ts"
import { onWorks } from "../support/wearing.ts"

const EFFORTS = [undefined, "off", "high"] as const
type Effort = (typeof EFFORTS)[number]
const WORDS = "The lamp is lit, and the tide is still a long way out."

/** The next macrotask, where the answer of a mock crosses into the fiber that reads it. */
const tick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
const settled = tick.pipe(Effect.repeat({ times: 4 }))
const each = <A, E>(all: readonly A[], run: (a: A) => Effect.Effect<unknown, E>) =>
  Effect.forEach(all, run, { discard: true })

/** A model that says nothing until told to, then stops in the middle of its words until told again. Like a real
 *  connection, it ends early only when the request is aborted. */
const thinker = (reply: (o: FakeCall) => FakeReply = () => ({ text: WORDS }), format?: Format) => {
  const asked = Promise.withResolvers<FakeCall>()
  const first = Promise.withResolvers<void>()
  const paused = Promise.withResolvers<void>()
  const rest = Promise.withResolvers<void>()
  const model: Model = fake(reply, format ? { format } : {})
  const sdk = model.model
  assert.ok(typeof sdk === "object" && sdk.specificationVersion === "v4")
  const [generate, stream] = [sdk.doGenerate.bind(sdk), sdk.doStream.bind(sdk)]
  const held = (gate: Promise<void>, signal: AbortSignal | undefined) =>
    new Promise<void>((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true })
      void gate.then(resolve)
    })
  sdk.doGenerate = async (o) => {
    asked.resolve(o)
    await held(first.promise, o.abortSignal)
    paused.resolve()
    await held(rest.promise, o.abortSignal)
    return generate(o)
  }
  sdk.doStream = async (o) => {
    asked.resolve(o)
    await held(first.promise, o.abortSignal)
    const answer = await stream(o)
    let deltas = 0
    const slow = new TransformStream<any, any>({
      transform: async (part, out) => {
        if (String(part.type).endsWith("-delta") && deltas++ === 2) {
          paused.resolve()
          await held(rest.promise, o.abortSignal)
        }
        out.enqueue(part)
      },
    })
    return { ...answer, stream: answer.stream.pipeThrough(slow) }
  }
  return { model, asked: asked.promise, speak: first.resolve, paused: paused.promise, goOn: rest.resolve }
}
type Thinker = ReturnType<typeof thinker>

/** `run` through an hour before its model's first word and twenty minutes in the middle of them. */
const waitedFor = <A, E>(t: Thinker, run: Effect.Effect<A, E>, what: string) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(run)
    yield* Effect.promise(() => t.asked)
    yield* TestClock.adjust("60 minutes")
    yield* settled
    assert.equal(fiber.pollUnsafe(), undefined, `${what}: still thinking after an hour`)
    t.speak()
    yield* Effect.promise(() => t.paused)
    yield* TestClock.adjust("20 minutes")
    yield* settled
    assert.equal(fiber.pollUnsafe(), undefined, `${what}: still mid-word after twenty minutes`)
    t.goOn()
    return yield* Fiber.join(fiber)
  })

const messages = [{ role: "user" as const, content: "How is the lamp?" }]
const MAIN = { provider: ProviderId.make("vendor"), model: ModelId.make("main") }
const chatOn = (model: Model, effort: Effort) => {
  const S = makeChatSession({ models: { resolve: () => ({ pair: MAIN, model }) } })
  if (effort) S.patchSettings({ effort })
  return S
}
const turnOf = (S: ReturnType<typeof makeChatSession>): ChatTurn => S.log.nodes.get(NodeId.make(0))!
const agentsAt = (effort: Effort): AgentDeltas => ({
  "builtin:narrator": { packs: { narrate: true }, ...(effort && onWorks("builtin:narrator", { effort })) },
  ...(effort && { "builtin:sweep": onWorks("builtin:sweep", { effort }) }),
})

it.effect("one request, whole, streamed, structured or a step, waits as long as its model thinks", () =>
  each(EFFORTS, (effort) =>
    Effect.gen(function* () {
      const o = effort ? { effort } : {}
      const whole = thinker()
      assert.equal((yield* waitedFor(whole, text(whole.model, messages, o), `text ${effort}`)).text, WORDS)
      const live = thinker()
      const spoken = streamed(live.model, messages, o).pipe(
        Effect.flatMap(({ parts, reply }) => Stream.runDrain(parts).pipe(Effect.andThen(reply))),
      )
      assert.equal((yield* waitedFor(live, spoken, `streamed ${effort}`)).text, WORDS)
      const json = thinker(() => ({ text: '{"lit":true}' }))
      const answered = object(json.model, Schema.Struct({ lit: Schema.Boolean }), messages, o)
      assert.deepEqual((yield* waitedFor(json, answered, `object ${effort}`)).value, { lit: true })
      const stepped = thinker()
      const agent = runAgent<string>({
        snapshot: {
          task: "chat",
          model: stepped.model,
          messages,
          tools: {},
          call: o,
          cacheKey: { toolChoice: "auto", ...o },
          completion: { kind: "text" },
          budget: {},
        },
        step: providerStep,
      })
      const out = yield* waitedFor(stepped, agent, `step ${effort}`)
      assert.deepEqual([out.status, out.status === "completed" && out.value], ["completed", WORDS])
    }),
  ),
)

it.effect("a chat's turn, its title and a story's scene wait as long, on every wire", () =>
  each(
    (["anthropic", "openai-compatible", "gemini"] as const).flatMap((format) =>
      EFFORTS.map((effort) => ({ format, effort })),
    ),
    ({ format, effort }) =>
      Effect.gen(function* () {
        const what = `${format} ${effort}`
        const talk = thinker(undefined, format)
        const S = chatOn(talk.model, effort)
        const line = { kind: "send" as const, input: { text: "How is the lamp?" } }
        const sent = Stream.runDrain(S.perform(line, makeRunSignal<ChatQuestion, ChatAnswer>().signal))
        yield* waitedFor(talk, sent, `chat ${what}`)
        assert.deepEqual([turnOf(S).status, chatTurnProse(turnOf(S))], ["generated", WORDS])

        const agents = resolveAgents(agentsAt(effort))
        const title = thinker(() => ({ text: "The lamp" }), format)
        const naming = askTitle(title.model, [turnOf(S)], prepareTitle(agents["builtin:sweep"], title.model))
        const named = yield* waitedFor(title, naming, `title ${what}`)
        assert.equal(named, "The lamp")

        const teller = thinker(() => ({ text: "", toolCalls: [{ name: "deliver", input: { text: WORDS } }] }), format)
        const story = makeSession({
          agents: () => agents,
          card: {
            ...chat,
            pipeline: {
              lookup: false,
              narrate: true,
              record: false,
              theater: false,
              polish: false,
              offstage: false,
            },
          },
          rows: () => ({}),
          model: () => ({ ...teller.model, tools: true }),
        })
        const root = yield* outcome(story.perform({ kind: "greet", greeting: 0 }))
        const telling = outcome(story.perform({ kind: "advance", parent: root.id, input: { text: "Look." } }))
        const told = yield* waitedFor(teller, telling, `scene ${what}`)
        assert.equal(prose(told), WORDS)
      }),
  ),
)

it.effect("Stop half an hour into the silence ends the request at once and frees the conversation", () =>
  Effect.gen(function* () {
    const clocked = yield* Effect.context<never>()
    yield* each(EFFORTS, (effort) =>
      Effect.gen(function* () {
        const t = thinker()
        const S = chatOn(t.model, effort)
        // the gate runs on the default runtime: its run is given this test's clock
        const gate = makeRunGate({
          ...S.adapter,
          run: (command: Parameters<typeof S.adapter.run>[0], signal: Parameters<typeof S.adapter.run>[1]) =>
            S.adapter.run(command, signal).pipe(Stream.provideContext(clocked)),
        })
        const events = gate.begin(S.command({ kind: "send", input: { text: "How is the lamp?" } }))
        const call = yield* Effect.promise(() => t.asked)
        yield* TestClock.adjust("30 minutes")
        yield* settled
        assert.ok(gate.current, "the run holds the conversation while its model thinks")
        assert.equal(gate.stop(), "halted")
        yield* Stream.runDrain(events) // ends with the run, no clock moved
        assert.equal(call.abortSignal?.aborted, true)
        assert.equal(gate.current, undefined)
        assert.equal(turnOf(S).status, "stopped")
        yield* gate.close
      }),
    )
  }),
)

it.effect("a clock a caller sets of its own accord fires on its millisecond, and not before", () =>
  Effect.gen(function* () {
    const expires = <A, E>(t: Thinker, run: Effect.Effect<A, E>, ms: number, said: RegExp) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(run)
        yield* Effect.promise(() => t.asked)
        yield* TestClock.adjust(ms - 1)
        yield* settled
        assert.equal(fiber.pollUnsafe(), undefined, `${said} a millisecond early`)
        yield* TestClock.adjust(1)
        const exit = yield* Fiber.await(fiber)
        assert.ok(Exit.isFailure(exit))
        assert.match(String(exit.cause), said)
      })
    const drained = (t: Thinker, timeout: { firstChunkMs?: number; totalMs?: number }) =>
      streamed(t.model, messages, { timeout }).pipe(Effect.flatMap(({ parts }) => Stream.runDrain(parts)))
    const [first, total, whole] = [thinker(), thinker(), thinker()]
    yield* expires(first, drained(first, { firstChunkMs: 90_000 }), 90_000, /first chunk timeout after 90000ms/)
    yield* expires(total, drained(total, { totalMs: 1_800_000 }), 1_800_000, /total timeout after 1800000ms/)
    yield* expires(
      whole,
      text(whole.model, messages, { timeout: { totalMs: 120_000 } }),
      120_000,
      /request timeout after 120000ms/,
    )
  }),
)
