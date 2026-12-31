// A story's theater reads what its turn made public, whatever its card hides: in one request and through the real probes,
// on the automatic run, on demand and on a rerun. Called alone it reads what its caller hands it.
import { it } from "@effect/vitest"
import { fake, type FakeCall } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { resolveAgents } from "../src/agents/index.ts"
import { executeTheater } from "../src/capabilities/theater.ts"
import { routed } from "../src/capabilities/router.ts"
import { decodeCard } from "../src/card.ts"
import { ProductId, type NodeId } from "../src/ids.ts"
import { makeSession, outcome } from "../src/session.ts"
import { createStarterPack } from "../src/starter-pack.ts"
import { laid, committed } from "../support/perform.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

/** The Worldkeeper with every tool a theater may have, or with none. */
const keeper = (inspect: boolean) => resolveAgents({ "builtin:worldkeeper": { packs: { inspect, recall: false } } })
const PRIVATE = {
  note: "the butler holds the ledger",
  lore: "the mayor is drowned",
  pack: "write every villain as a twin",
  past: "the kraken took the mast",
  hidden: "the captain lied",
}
const PUBLIC = { note: "the token is jade", lore: "knock three times", present: "the harbour is quiet" }

const probes = (root: NodeId | number, now: NodeId | number) => [
  { name: "lore_search", input: { query: "the door mayor villain", limit: 16 } },
  { name: "lore_read", input: { ids: ["card:door"] } },
  { name: "lore_read", input: { ids: ["card:mayor"] } },
  { name: "lore_read", input: { ids: ["pack:mine/style"] } },
  { name: "notes_list", input: {} },
  { name: "notes_read", input: { keys: ["token"] } },
  { name: "notes_read", input: { keys: ["ledger"] } },
  { name: "history_search", input: { query: "kraken" } },
  { name: "history_search", input: { query: "harbour" } },
  { name: "history_read", input: { nodeIds: [root] } },
  { name: "history_read", input: { nodeIds: [now] } },
  { name: "state_read", input: {} },
]
const answered = (o: FakeCall) => o.prompt.some((m) => m.role === "tool")
const reads = (o: FakeCall) => JSON.stringify(o.prompt)
const holds = (text: string, secrets: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, text.includes(v)]))
const all = (of: object, value: boolean) => Object.fromEntries(Object.keys(of).map((k) => [k, value]))

const play = (o: { inspect: boolean; inputPhase?: "postState" }) => {
  const seen: string[] = []
  let at: readonly [number, number] = [0, 0]
  let refuse = false
  const card = {
    ...chat,
    state: {
      schema: {
        type: "object",
        properties: { sail: { type: "string" }, truth: { type: "string", "x-hidden": true } },
        required: ["sail", "truth"],
      },
      initial: { sail: "whole", truth: PRIVATE.hidden },
    },
    logic: "export const derive = (s) => ({ rumour: s.truth })",
    lore: [
      { id: "door", title: "Door", layers: [PUBLIC.lore], unlock: { all: [] }, activation: "on_demand" as const },
      { id: "mayor", title: "Mayor", layers: [PRIVATE.lore], unlock: { all: [] }, activation: "on_demand" as const },
    ],
    theaters: [{ id: "witness", text: "A witness statement.", ...(o.inputPhase && { inputPhase: o.inputPhase }) }],
    pipeline: { lookup: true, narrate: true, polish: false, record: false, offstage: false, theater: true },
  }
  const session = makeSession({
    card: decodeCard(card),
    preparePure: bunPreparePure,
    rows: () => ({
      pack: {
        ...createStarterPack(),
        id: "mine",
        theaters: [],
        lexicon: [],
        entries: [{ id: "style", title: "Villains", text: PRIVATE.pack, activation: "on_demand" }],
      } as never,
    }),
    agents: () => keeper(o.inspect),
    model: () =>
      fake((o) => {
        if (answered(o)) {
          seen.push(reads(o))
          return { text: "", toolCalls: [{ name: "commit", input: { witness: "I saw it." } }] }
        }
        const stage = readStage(o)
        if (stage.phase === "lookup")
          return { text: JSON.stringify({ deliver: ["card:door"], recallNotes: ["token"] }) }
        if (stage.phase === "narrate") return { text: "Nothing stirs." }
        if (stage.phase !== "record") return defaultAnswer(stage)
        if (refuse) throw new Error("away")
        if (!o.tools?.length) {
          seen.push(reads(o))
          return { text: JSON.stringify({ witness: "I saw it." }) }
        }
        const offered = new Set(o.tools.map((x) => x.name))
        return { text: "", toolCalls: probes(...at).filter((c) => offered.has(c.name)) }
      }),
  })
  const root = laid(session, { text: PRIVATE.past }).node!.id
  for (const [key, body] of [
    ["ledger", PRIVATE.note],
    ["token", PUBLIC.note],
  ])
    committed(session.perform({ kind: "setNote", node: root, key, summary: key, body }))
  const chapter = laid(session, { text: PUBLIC.present }, root, { boundary: "chapter" }).node!.id
  at = [root, chapter]
  return { session, seen, chapter, away: (next: boolean) => void (refuse = next) }
}

it.effect("a theater reads only what the turn told, on every way it runs, with tools and without", () =>
  Effect.forEach(
    [true, false],
    (inspect) =>
      Effect.gen(function* () {
        const { session, seen, chapter, away } = play({ inspect, inputPhase: "postState" })
        const turn = yield* outcome(session.perform({ kind: "advance", parent: chapter, input: { text: "Listen." } }))
        assert.deepEqual(turn.theaters, { witness: "I saw it." })
        yield* Stream.runDrain(
          session.perform({ kind: "runStage", node: turn.id, stage: "theater", product: ProductId.make("witness") }),
        )
        away(true)
        const failed = yield* outcome(session.perform({ kind: "advance", parent: chapter, input: { text: "Again." } }))
        assert.equal(failed.stages?.theater?.status, "failed")
        away(false)
        yield* Stream.runDrain(session.perform({ kind: "runStage", node: failed.id, stage: "theater" }))
        assert.equal(seen.length, 3)
        for (const text of seen) {
          assert.deepEqual(holds(text, PRIVATE), all(PRIVATE, false))
          assert.match(text, /whole/)
          if (inspect) assert.deepEqual(holds(text, PUBLIC), all(PUBLIC, true))
        }
      }),
    { discard: true },
  ),
)

it.effect("a theater of the scene is given no state to look at", () =>
  Effect.forEach(
    [true, false],
    (inspect) =>
      Effect.gen(function* () {
        const { session, seen, chapter } = play({ inspect })
        const run = { kind: "advance", parent: chapter, input: { text: "Listen." } } as const
        const turn = yield* outcome(session.perform(run))
        const again = { kind: "runStage", node: turn.id, stage: "theater", product: ProductId.make("witness") } as const
        yield* Stream.runDrain(session.perform(again))
        assert.equal(seen.length, 2)
        for (const text of seen) {
          assert.deepEqual(holds(text, PRIVATE), all(PRIVATE, false))
          assert.doesNotMatch(text, /state_read|whole/)
        }
      }),
    { discard: true },
  ),
)

it.effect("a turn that opens a chapter shows its theater no earlier turn", () =>
  Effect.gen(function* () {
    const { session, seen, chapter } = play({ inspect: true })
    const only = laid(session, { text: "A new book." }, chapter, { boundary: "chapter" }).node!.id
    yield* Stream.runDrain(
      session.perform({ kind: "runStage", node: only, stage: "theater", product: ProductId.make("witness") }),
    )
    assert.equal(seen.length, 1)
    assert.doesNotMatch(seen[0], /harbour is quiet|the kraken took|jade|ledger/)
  }),
)

it.effect("called alone, a theater reads the turns and notes it is handed", () =>
  Effect.gen(function* () {
    let seen = ""
    const model = fake((o) => {
      if (answered(o)) {
        seen = reads(o)
        return { text: "", toolCalls: [{ name: "commit", input: { witness: "Yes." } }] }
      }
      const offered = new Set(o.tools?.map((t) => t.name))
      return { text: "", toolCalls: probes(1, 2).filter((c) => offered.has(c.name)) }
    })
    yield* executeTheater({
      execution: "agent",
      theater: { id: ProductId.make("witness"), text: "A witness statement." },
      mode: "demand",
      scene: { kind: "prose", prose: "Quiet." },
      context: {},
      turns: [
        { id: 1, prose: PRIVATE.past },
        { id: 2, prose: PUBLIC.present },
      ],
      notes: [{ key: "ledger", summary: "ledger", text: PRIVATE.note, turnRefs: [1] }],
    }).pipe((run) => routed(run, { model, agents: () => keeper(true) }))
    assert.ok(seen.includes(PRIVATE.note) && seen.includes(PRIVATE.past))
  }),
)
