// A role's contract drives its work: what it declares (its prompt's order, effort, budget, continuation, Hat) is what the
// provider receives, and what ran is what the call and the frozen plan record.
import { it } from "@effect/vitest"
import { fake, fakeDecision, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import type { Model } from "@effect-tavern/provider/src/call.ts"
import { Cause, Effect, Exit, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"
import assert from "node:assert/strict"
import {
  BUILTIN_AGENTS,
  cardAgents,
  resolveAgents,
  type AgentDefinition,
  type AgentDelta,
  type AgentDeltas,
  type PromptPart,
} from "../src/agents/index.ts"
import { acceptMedia, type MediaAgain, type MediaProposal } from "../src/capabilities/media.ts"
import { offstageCompiler } from "../src/capabilities/compile-prompt.ts"
import { decodeCard } from "../src/card.ts"
import type { Hat } from "../src/fragment.ts"
import { HatId, type NodeId, ProductId, ProviderId } from "../src/ids.ts"
import { textOf } from "../src/journal.ts"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { createStarterPack } from "../src/starter-pack.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { onWorks } from "../support/wearing.ts"
import { chat } from "./cards/index.ts"

const [narrator, worldkeeper] = BUILTIN_AGENTS
const NARRATOR = narrator.id
const WORLDKEEPER = worldkeeper.id
const state = {
  schema: { type: "object", properties: { sail: { type: "string" } }, required: ["sail"] },
  initial: { sail: "whole" },
}
const quiet = { lookup: false, polish: false, record: false, theater: false, offstage: false }
const effortOf = (o: FakeCall) =>
  (o.providerOptions as { compat?: { reasoningEffort?: string } } | undefined)?.compat?.reasoningEffort
const said = (o: FakeCall) => o.prompt.map(fakeText)

const play = (
  o: {
    card?: object
    agents?: AgentDeltas
    definitions?: readonly AgentDefinition[]
    model?: Partial<Model>
    hats?: readonly Hat[]
    logic?: boolean
    reply?: (o: FakeCall) => FakeReply
  } = {},
) => {
  const sent: FakeCall[] = []
  let roles = resolveAgents(o.agents ?? {}, o.definitions)
  const events: Event[] = []
  const card = decodeCard({ ...chat, pipeline: quiet, ...o.card })
  const session = makeSession({
    card,
    rows: () => ({}),
    ...(o.logic && { preparePure: bunPreparePure }),
    agents: () => roles,
    hat: (id) => o.hats?.find((h) => h.id === id),
    model: () => ({
      ...fake((call) => {
        sent.push(call)
        return o.reply?.(call) ?? defaultAnswer(readStage(call))
      }),
      provider: "relay",
      ...o.model,
    }),
  })
  const perform = (command: Parameters<typeof session.perform>[0]) =>
    outcome(session.perform(command).pipe(Stream.tap((e) => Effect.sync(() => void events.push(e)))))
  return { sent, events, session, perform, become: (next: typeof roles) => void (roles = next) }
}
const callsOf = (events: readonly Event[]) => events.flatMap((e) => (e.kind === "call" ? [e] : []))

it.effect("a work with no effort of its own leaves the model's, in one request and in a loop alike", () =>
  Effect.forEach(
    [
      { effort: undefined, expected: "high" },
      { effort: "low" as const, expected: "low" },
    ],
    ({ effort, expected }) =>
      Effect.gen(function* () {
        const own = (role: string): AgentDelta => (effort ? onWorks(role, { effort }) : {})
        const run = (loop: boolean) =>
          Effect.gen(function* () {
            const p = play({
              card: { state, pipeline: { ...quiet, record: true } },
              agents: {
                [NARRATOR]: { ...own(NARRATOR), packs: { narrate: loop } },
                [WORLDKEEPER]: own(WORLDKEEPER),
              },
              model: { effort: "high" },
            })
            const turn = yield* p.perform({ kind: "advance", input: { text: "The sail tore." } })
            assert.equal(turn.frozenPlan?.narrate, loop ? "agent" : "direct")
            assert.equal(turn.frozenPlan?.record, "agent")
            assert.deepEqual([...new Set(p.sent.map(effortOf))], [expected])
            assert.deepEqual([...new Set(callsOf(p.events).map((c) => c.agent?.effort))], [expected])
          })
        yield* run(false)
        yield* run(true)
      }),
    { discard: true },
  ),
)

const input = (slot: string): PromptPart => ({ kind: "input", slot })
const withRecord = (parts: readonly PromptPart[]): readonly AgentDefinition[] =>
  BUILTIN_AGENTS.map((d) =>
    d.id === WORLDKEEPER
      ? { ...d, works: { ...d.works, record: { ...d.works.record, packs: [], prompt: { parts } } } }
      : d,
  )

it.effect("the declared parts decide the order a request goes out in, and an unknown one is refused before it", () =>
  Effect.gen(function* () {
    const card = { state, pipeline: { ...quiet, record: true } }
    const agents = { [WORLDKEEPER]: { works: { record: { userAdditions: "Mind the rigging." } } } }
    const run = (parts: readonly PromptPart[]) =>
      Effect.gen(function* () {
        const p = play({ card, agents, definitions: withRecord(parts) })
        const turn = yield* p.perform({ kind: "advance", prose: "The sail tore." })
        return { turn, sent: p.sent }
      })
    const swapped = yield* run([
      { kind: "literal", role: "system", zone: "static", text: "Keep the log." },
      input("scene"),
      { kind: "additions" },
      input("reference"),
      input("task"),
    ])
    const [literal, scene, additions, reference, task] = said(swapped.sent[0])
    assert.equal(literal, "Keep the log.")
    assert.match(scene, /^<scene>\nThe sail tore\./)
    assert.match(additions, /Mind the rigging\./)
    assert.match(reference, /<state>/)
    assert.ok(task)
    const broken = yield* Effect.exit(run([input("scene"), input("weather"), input("task")]))
    assert.match(String(broken), /has no "weather" to put in its prompt/)
  }),
)

const motifsTold = (agents: AgentDeltas) =>
  Effect.gen(function* () {
    const hat = (id: string): Hat => ({
      id: HatId.make(id),
      name: id,
      review: { head: [{ role: "system", text: `Hat of ${id}.` }] },
    })
    const sent: FakeCall[] = []
    const session = makeSession({
      card: { ...chat, state: undefined, theaters: [] },
      rows: () => ({ pack: { ...createStarterPack(), theaters: [], lexicon: [], polish: { echo: true } } }),
      agents: () => resolveAgents(agents),
      hat,
      decision: () => fakeDecision(() => ({})),
      model: () =>
        fake((o) => {
          sent.push(o)
          return readStage(o).phase === "direct"
            ? { text: JSON.stringify({ motifs: ["metal light"] }) }
            : { text: "Dusk." }
        }),
    })
    const on = (parent: NodeId | null) =>
      Effect.map(outcome(session.perform({ kind: "advance", parent, input: { text: "On." } })), (t) => t.id)
    const third = yield* on(null).pipe(Effect.flatMap(on), Effect.flatMap(on))
    yield* Stream.runDrain(session.prepareMotifs(third, () => true)!)
    return said(sent.at(-1)!).join("\n")
  })

it.effect("motifs wear the Sweep's own Hat for them, whatever the Worldkeeper wears", () =>
  Effect.gen(function* () {
    const keeper = { [WORLDKEEPER]: onWorks(WORLDKEEPER, { hat: HatId.make("keeper") }) }
    const told = yield* motifsTold({ ...keeper, "builtin:sweep": { works: { motifs: { hat: HatId.make("sweep") } } } })
    assert.match(told, /Hat of sweep\./)
    assert.doesNotMatch(told, /Hat of keeper\./)
    const bare = yield* motifsTold({ ...keeper, "builtin:sweep": { works: { product: { hat: HatId.make("sweep") } } } })
    assert.doesNotMatch(bare, /Hat of /, "motifs with none of their own wear none")
  }),
)

it.effect("the output budget and the continuations a role declares are the ones its calls run under", () =>
  Effect.gen(function* () {
    const prose = (attempts?: number) =>
      BUILTIN_AGENTS.map((d) =>
        d.id === NARRATOR
          ? {
              ...d,
              works: {
                ...d.works,
                narrate: {
                  ...d.works.narrate,
                  budget: { outputTokens: 321 },
                  completion: { kind: "prose" as const, ...(attempts && { continuation: { attempts } }) },
                },
              },
            }
          : d,
      )
    const run = (attempts: number | undefined, asked: number) =>
      Effect.gen(function* () {
        const p = play({
          definitions: prose(attempts),
          model: { prefill: true },
          reply: () => ({ text: "Rain", cut: true }),
        })
        const turn = yield* p.perform({ kind: "advance", input: { text: "On." } })
        assert.equal(p.sent.length, asked)
        assert.equal(textOf(turn.reply), "Rain".repeat(asked))
        assert.deepEqual([...new Set(p.sent.map((o) => o.maxOutputTokens))], [321])
      })
    yield* run(undefined, 1)
    yield* run(1, 2)
    yield* run(3, 4)
  }),
)

const arbiter: AgentDefinition = {
  ...worldkeeper,
  id: "arbiter",
  name: "Arbiter",
  capabilities: [{ id: "look", label: "Look", enabled: "default", capabilities: [{ kind: "state" }] }],
  works: {
    product: {
      prompt: {
        parts: [
          { kind: "literal", role: "system", zone: "static", text: "Only the witness may speak." },
          input("scene"),
          { kind: "additions" },
          input("task"),
        ],
      },
      packs: ["look"],
      completion: { kind: "json", exploration: { maxSteps: 2 } },
      cadence: "oneshot",
      budget: {},
    },
  },
}

it("a companion is refused for what no product request could honour", () => {
  const { product } = arbiter.works
  const of = (over: object, more: object = {}) => ({
    ...chat,
    agents: [{ ...arbiter, ...more, works: { product: { ...product, ...over } } }],
  })
  const parts = (...extra: PromptPart[]) => ({ prompt: { parts: [...product.prompt.parts, ...extra] } })
  assert.throws(() => decodeCard(of({ completion: { kind: "json", schema: { kind: "question" } } })))
  assert.throws(() => decodeCard(of({ completion: { kind: "prose" } })), /json/)
  assert.throws(() => decodeCard(of(parts(input("fiction")))), /has no "fiction"/)
  assert.throws(() => decodeCard(of(parts({ kind: "hat", slot: "tail" }))), /cannot wear/)
  assert.throws(() => decodeCard(of(parts({ kind: "delivery" }))), /has no delivery/)
  assert.throws(() => decodeCard(of({ prompt: { parts: [input("scene")] } })), /never asks/)
  assert.throws(() => decodeCard({ ...chat, agents: [{ ...arbiter, works: { rule: product } }] }), /cannot do "rule"/)
  const required = arbiter.capabilities.map((pack) => ({ ...pack, enabled: "required" }))
  assert.throws(
    () => decodeCard(of({}, { capabilities: required })),
    /cannot require its pack "look": the player decides/,
  )
  assert.ok(decodeCard(of({})))
})

it("a companion may make a scene's media, beside a product or alone, with the outside tools a pack of its asks for", () => {
  const { product } = arbiter.works
  const tools = (kind: string) => [{ id: "tools", label: "Tools", enabled: "optional", capabilities: [{ kind }] }]
  const maker = (kind: string, works: object) => ({
    ...chat,
    agents: [{ ...arbiter, capabilities: [...arbiter.capabilities, ...tools(kind)], works }],
  })
  const media = { ...product, packs: ["look", "tools"] }
  const made = decodeCard(maker("external", { media }))
  assert.ok(decodeCard(maker("external", { media, product })))
  assert.throws(() => decodeCard(maker("state", { media })), /needs a pack with "external"/)
  assert.throws(() => decodeCard(maker("external", { media: product })), /needs a pack with "external"/)
  const [painter] = made.agents!
  const greedy = { ...painter.capabilities[1], capabilities: ["external", "catalog", "ask"].map((kind) => ({ kind })) }
  const [held] = cardAgents("ferry", [
    { ...painter, capabilities: [painter.capabilities[0], greedy as (typeof painter.capabilities)[1]] },
  ])
  assert.deepEqual(
    held.capabilities[1].capabilities,
    [{ kind: "external" }],
    "the library and the player's ear stay shut",
  )
})

it("what a companion hands in is checked against its own run, every fault in words it can mend by", () => {
  const image = { hash: "a", ext: "png", mime: "image/png", kind: "image" } as const
  const sound = { hash: "b", ext: "mp3", mime: "audio/mpeg", kind: "audio" } as const
  const shelf: Record<string, typeof image | typeof sound> = { "media:1": image, "media:2": sound }
  const accept = (proposal: MediaProposal, again?: MediaAgain) =>
    acceptMedia(proposal, { agent: "painter", paragraphs: 2, resolve: (ref) => shelf[ref], again })
  const at = (mediaRef: string, afterParagraph = 1) => ({ mediaRef, afterParagraph })
  const { kind: _i, ...picture } = image
  const { kind: _s, ...line } = sound
  assert.deepEqual(
    accept({ illustrations: [{ ...at("media:1", 2), label: " A gate " }], audio: [{ mediaRef: "media:2" }] }),
    {
      ok: true,
      value: {
        illustrations: [{ agent: "painter", ...picture, label: "A gate", afterParagraph: 2 }],
        audio: [{ agent: "painter", ...line }],
      },
    },
  )
  assert.deepEqual(accept({}), { ok: true, value: {} }, "a scene may need nothing")
  const why = (...args: Parameters<typeof accept>) => {
    const answer = accept(...args)
    return answer.ok ? "" : answer.message
  }
  assert.match(why({ illustrations: [at("media:9")] }), /media:9: no tool returned this/)
  assert.match(why({ illustrations: [at("media:2")] }), /media:2 is audio: it goes in audio/)
  assert.match(why({ illustrations: [at("media:1", 0)] }), /the scene has 1 to 2/)
  assert.match(why({ illustrations: [{ ...at("media:1"), aspect: "9 / 1" }] }), /aspect must be/)
  assert.match(why({ illustrations: [at("media:1"), at("media:1", 2)] }), /given twice/)
  const both = why({ illustrations: [at("media:9", 5)] })
  assert.equal(both.split("\n").length, 2, "every fault at once")
  const again = { kind: "image", was: "the gate" } as const
  assert.match(why({}, again), /the one new picture and nothing else/)
  assert.match(why({ illustrations: [at("media:1")], audio: [{ mediaRef: "media:2" }] }, again), /nothing else/)
  assert.equal(why({ illustrations: [at("media:1")] }, again), "")
})

// A thinking model's reasoning counts against the limit, so the loop's own defaults never become one.
it.effect("a request carries an output limit only when its work declares one, alone or inside a loop", () =>
  Effect.forEach(
    [undefined, 777].flatMap((outputTokens) => [false, true].map((loop) => ({ outputTokens, loop }))),
    ({ outputTokens, loop }) =>
      Effect.gen(function* () {
        const budget = outputTokens ? { outputTokens } : {}
        const p = play({
          card: { state, pipeline: { ...quiet, record: true } },
          agents: { [NARRATOR]: { packs: { narrate: loop } } },
          definitions: BUILTIN_AGENTS.map((d) => ({
            ...d,
            works: Object.fromEntries(Object.entries(d.works).map(([work, c]) => [work, { ...c, budget }])),
          })),
        })
        const turn = yield* p.perform({ kind: "advance", input: { text: "The sail tore." } })
        assert.equal(turn.frozenPlan?.narrate, loop ? "agent" : "direct")
        assert.equal(turn.frozenPlan?.record, "agent")
        assert.ok(p.sent.length >= 2)
        assert.deepEqual([...new Set(p.sent.map((o) => o.maxOutputTokens))], [outputTokens])
      }),
    { discard: true },
  ),
)

it.effect("a role's time limit covers the whole of a streamed request, not the wait for its first word", () =>
  Effect.gen(function* () {
    const p = play({
      definitions: BUILTIN_AGENTS.map((d) =>
        d.id === NARRATOR
          ? { ...d, works: { ...d.works, narrate: { ...d.works.narrate, budget: { activeMs: 60 } } } }
          : d,
      ),
      reply: () => ({ text: "The rain goes on. ".repeat(20), delay: 100 }),
    })
    const running = yield* Effect.forkChild(p.perform({ kind: "advance", input: { text: "On." } }))
    // the words arrive in real time, the limit passes on the test's clock: only once the first ones are in
    yield* Effect.promise(async () => {
      while (!p.events.some((e) => e.kind === "delta")) await new Promise((next) => setTimeout(next, 5))
    })
    yield* TestClock.adjust(60)
    const turn = yield* Fiber.join(running)
    assert.equal(turn.proseStatus, "truncated")
    assert.ok(textOf(turn.reply).length < 360)
  }),
)

it.effect("a companion's product runs in the form its turn froze, and is compiled offline as it was asked", () =>
  Effect.gen(function* () {
    const card = {
      state,
      agents: [arbiter],
      theaters: [
        { id: "witness", text: "A witness statement.", agentRef: "arbiter", inputPhase: "postState" },
        { id: "aside", text: "A quiet aside." },
      ],
      pipeline: { ...quiet, theater: true },
    }
    const id = `card:${chat.id}:arbiter`
    const settings = { [id]: { works: { product: { userAdditions: "In verse.", effort: "low" as const } } } }
    const definitions = [...BUILTIN_AGENTS, ...cardAgents(chat.id, [arbiter])]
    let refuse = false
    const p = play({
      card,
      agents: settings,
      definitions,
      reply: (o) =>
        said(o).join().includes("Only the witness")
          ? o.tools?.length
            ? { text: "", toolCalls: [{ name: "commit", input: { witness: "I saw it." } }] }
            : { text: JSON.stringify({ witness: "I saw it." }) }
          : readStage(o).phase === "narrate"
            ? { text: refuse ? "" : "It held." }
            : { text: JSON.stringify({ aside: "Hush." }) },
    })
    const turn = yield* p.perform({ kind: "advance", prose: "The sail tore." })
    assert.deepEqual(turn.theaters, { witness: "I saw it.", aside: "Hush." })
    assert.deepEqual([turn.frozenPlan?.theater, turn.frozenPlan?.products], ["direct", { witness: "agent" }])
    const ran = callsOf(p.events).find((c) => c.product === "witness")!
    assert.equal(ran.execution, "agent")
    assert.deepEqual(ran.agent, { id, work: "product", provider: ProviderId.make("relay"), effort: "low" })
    const live = p.sent.find((o) => said(o).join().includes("Only the witness"))!

    const compiled = yield* offstageCompiler.run({
      stage: "theater",
      input: {
        theater: {
          id: ProductId.make("witness"),
          text: "A witness statement.",
          agentRef: "arbiter",
          inputPhase: "postState",
        },
        mode: "auto",
        scene: { kind: "prose", prose: "The sail tore." },
        context: { state: state.initial },
      },
      roles: { settings, card: { id: chat.id, agents: [arbiter] } },
    })
    assert.deepEqual(
      compiled.messages.map((m) => m.content),
      said(live),
    )
    assert.deepEqual([compiled.execution, compiled.effort], ["agent", "low"])

    // the role is direct from here on: a turn that froze its plan before keeps the form it froze
    refuse = true
    const cut = yield* Effect.exit(p.perform({ kind: "advance", input: { text: "On." } }))
    assert.ok(Exit.isFailure(cut))
    const failed = p.session.log.head!
    p.become(resolveAgents({ [id]: { packs: { look: false } } }, definitions))
    refuse = false
    const formOf = (events: readonly Event[]) => callsOf(events).find((c) => c.product === "witness")?.execution
    p.events.length = 0
    yield* p.perform({ kind: "runStage", node: failed, stage: "narrate" })
    assert.equal(formOf(p.events), "agent")
    p.events.length = 0
    const next = yield* p.perform({ kind: "advance", input: { text: "On." } })
    assert.deepEqual([next.frozenPlan?.products, formOf(p.events)], [{ witness: "direct" }, undefined])
  }),
)

const reads = { packs: { narrate: true } }
it.effect(
  "prose that looks things up is refused on a model without tools before anything is asked, and so is its retry",
  () =>
    Effect.gen(function* () {
      const model: { tools: boolean } = { tools: false }
      let refuse = false
      const p = play({
        card: { state, pipeline: { ...quiet, lookup: true, record: true } },
        agents: { [NARRATOR]: reads },
        model,
        reply: (o) => {
          const doc = readStage(o)
          return refuse && doc.phase === "narrate" ? { text: "" } : defaultAnswer(doc)
        },
      })
      const line = { kind: "advance", input: { text: "On." } } as const
      const refused = (command: Parameters<typeof p.perform>[0], why: RegExp) =>
        Effect.map(Effect.exit(p.perform(command)), (e) =>
          assert.match(Exit.isFailure(e) ? Cause.pretty(e.cause) : "", why),
        )
      yield* refused(line, /"Narration tools" on, .*no tool calls/)
      assert.deepEqual([p.sent.length, p.session.log.nodes.size], [0, 0])

      // a turn frozen with tools, its prose failed, and the model changed since
      model.tools = true
      refuse = true
      const cut = yield* Effect.exit(p.perform(line))
      assert.ok(Exit.isFailure(cut))
      const failed = p.session.log.head!
      assert.equal(p.session.log.nodes.get(failed)!.frozenPlan!.narrate, "agent")
      model.tools = false
      refuse = false
      p.sent.length = 0
      const again = { kind: "runStage", node: failed, stage: "narrate" } as const
      yield* refused(again, /no tool calls/)
      p.become(resolveAgents({}))
      yield* refused(again, /reword the turn/)
      assert.equal(p.sent.length, 0)
      // where nothing is looked up, the same model writes and records in one request each
      const turn = yield* p.perform(line)
      assert.deepEqual([turn.frozenPlan!.narrate, turn.frozenPlan!.record], ["direct", "direct"])
    }),
)

it.effect("a retry asks a frozen loop in one request when its model has lost tools since", () =>
  Effect.gen(function* () {
    const model: { tools: boolean } = { tools: true }
    let refuse = true
    const p = play({
      card: { state, pipeline: { ...quiet, record: true } },
      model,
      reply: (o) => {
        const doc = readStage(o)
        if (doc.phase === "narrate") return { text: refuse ? "" : "It tore." }
        return o.tools?.length ? defaultAnswer(doc) : { text: JSON.stringify({ state: { sail: "torn" } }) }
      },
    })
    const cut = yield* Effect.exit(p.perform({ kind: "advance", input: { text: "On." } }))
    assert.ok(Exit.isFailure(cut))
    const node = p.session.log.head!
    assert.equal(p.session.log.nodes.get(node)!.frozenPlan!.record, "agent")
    model.tools = false
    refuse = false
    const turn = yield* p.perform({ kind: "runStage", node, stage: "narrate" })
    assert.equal(turn.stages?.record?.status, "committed")
    assert.deepEqual(
      callsOf(p.events).flatMap((c) => (c.phase === "record" ? [c.execution] : [])),
      [undefined],
    )
  }),
)

it.effect("a stage asked for by hand runs in its own form though its turns leave it closed", () =>
  Effect.gen(function* () {
    const witness = { id: "witness", text: "A witness statement.", agentRef: "arbiter", inputPhase: "postState" }
    const p = play({
      card: {
        state,
        agents: [arbiter],
        theaters: [witness, { id: "aside", text: "A quiet aside." }],
        pipeline: quiet,
      },
      agents: { [NARRATOR]: { packs: { revision: true } }, [WORLDKEEPER]: { packs: { inspect: true } } },
      definitions: [...BUILTIN_AGENTS, ...cardAgents(chat.id, [arbiter])],
      reply: (o) => {
        const id = said(o).join().includes("Only the witness") ? "witness" : "aside"
        const input =
          readStage(o).phase === "record" && o.tools?.some((t) => t.name === "state_validate")
            ? { state: { sail: "torn" } }
            : { [id]: "Hush." }
        return { text: "", toolCalls: [{ name: "commit", input }] }
      },
    })
    const turn = yield* p.perform({ kind: "advance", prose: "The sail tore." })
    assert.deepEqual([turn.frozenPlan!.theater, turn.frozenPlan!.record, p.sent.length], ["off", "off", 0])
    const ran = (command: Parameters<typeof p.perform>[0], ...stages: readonly string[]) =>
      Effect.gen(function* () {
        p.events.length = 0
        yield* p.perform(command)
        const forms = callsOf(p.events).map((c) => `${c.product ?? c.phase} ${c.execution}`)
        assert.deepEqual(new Set(forms), new Set(stages.map((s) => `${s} agent`)))
      })
    const run = { kind: "runStage", node: turn.id } as const
    yield* ran({ ...run, stage: "record" }, "record")
    yield* Effect.forEach(["aside", "witness"], (id) =>
      ran({ ...run, stage: "theater", product: ProductId.make(id) }, id),
    )
    const bare = yield* p.perform({ kind: "advance", prose: "The mast held." })
    yield* ran({ ...run, node: bare.id, stage: "theater" }, "aside", "witness")
  }),
)

it.effect("a dream compiled offline takes the form its notes leave it", () =>
  Effect.gen(function* () {
    const compiled = (size: number) =>
      offstageCompiler.run({
        stage: "dream",
        input: {
          turns: [{ id: 1, prose: "The sail tore." }],
          notes: ["a", "b", "c"].map((key) => ({ key, summary: key, text: "x".repeat(size), turnRefs: [] })),
        },
      })
    const [fits, crowded] = [yield* compiled(10), yield* compiled(12_000)]
    const text = (c: typeof fits) => JSON.stringify(c.messages)
    assert.deepEqual([fits.execution, crowded.execution], ["direct", "agent"])
    assert.match(text(fits), /<note_bodies>/)
    assert.match(text(crowded), /notes_read/)
  }),
)

it.effect("a dream that cannot loop over notes too many to show is compiled as the pick it opens with", () =>
  Effect.gen(function* () {
    const wears = (hat: string, additions: string) => ({ hat: HatId.make(hat), userAdditions: additions })
    const roles = {
      settings: { [WORLDKEEPER]: { works: { dreamPick: wears("pick", "PICKING"), dream: wears("keep", "KEEPING") } } },
      hats: ["pick", "keep"].map((id) => ({
        id: HatId.make(id),
        name: id,
        review: { head: [{ role: "user" as const, text: `HAT_${id}` }] },
      })),
    }
    const compiled = (size: number, tools: boolean) =>
      Effect.map(
        offstageCompiler.run({
          stage: "dream",
          roles,
          wire: { tools },
          input: {
            turns: [{ id: 1, prose: "The sail tore." }],
            notes: ["a", "b", "c"].map((key) => ({ key, summary: key, text: "x".repeat(size), turnRefs: [] })),
          },
        }),
        (c) => {
          const text = JSON.stringify(c.messages)
          return [c.execution, ["HAT_pick", "PICKING", "HAT_keep", "KEEPING"].filter((w) => text.includes(w))]
        },
      )
    const crowded = yield* compiled(12_000, false)
    const looped = yield* compiled(12_000, true)
    const fits = yield* compiled(10, false)
    assert.deepEqual(crowded, ["direct", ["HAT_pick", "PICKING"]])
    assert.deepEqual(looped, ["agent", ["HAT_keep", "KEEPING"]])
    assert.deepEqual(fits, ["direct", ["HAT_keep", "KEEPING"]])
  }),
)

it.effect("only a turn that narrates meets the narrator's conflict: supplied prose and a logic step go through", () =>
  Effect.gen(function* () {
    const p = play({
      card: {
        state,
        logic: "export function act(s) { return { state: { ...s, sail: 'torn' }, events: ['gust'] } }",
        pipeline: { ...quiet, record: true },
      },
      logic: true,
      agents: { [NARRATOR]: reads },
      model: { tools: false },
      reply: () => ({ text: JSON.stringify({ state: { sail: "torn" } }) }),
    })
    const supplied = yield* p.perform({ kind: "advance", prose: "The sail tore." })
    assert.deepEqual([supplied.frozenPlan!.narrate, supplied.stages?.record?.status], ["off", "committed"])
    yield* p.perform({ kind: "runStage", node: supplied.id, stage: "record" })
    const told = yield* p.perform({ kind: "advance", facts: "A gust.", stages: { narrate: false } })
    assert.equal(told.stages?.record?.status, "committed")
    const asked = p.sent.length
    const step = yield* p.perform({
      kind: "advance",
      action: { type: "wait" },
      stages: { narrate: false, record: false },
    })
    assert.deepEqual([step.proseStatus, step.pre?.events, p.sent.length], ["omitted", ["gust"], asked])
  }),
)

it.effect("a polish asked for by hand looks things up as its role says, though its card polishes nothing", () =>
  Effect.gen(function* () {
    const p = play({
      card: { lexicon: [{ id: "slow", pattern: "缓缓" }] },
      agents: { [NARRATOR]: { packs: { revision: true } } },
      reply: (o) => {
        const { targets } = readStage(o)
        return {
          text: "",
          toolCalls: [{ name: "commit", input: Object.fromEntries(targets.map(([id]) => [id, "灯亮了。"])) }],
        }
      },
    })
    const turn = yield* p.perform({ kind: "advance", prose: "他缓缓转身。她微微点头。".repeat(50) })
    assert.deepEqual([turn.frozenPlan!.polish, p.sent.length], ["off", 0])
    const next = yield* p.perform({ kind: "runStage", node: turn.id, stage: "polish" })
    assert.equal(next.stages?.polish?.status, "committed")
    assert.deepEqual(
      callsOf(p.events).map((c) => [c.phase, c.execution]),
      [["polish", "agent"]],
    )
  }),
)
