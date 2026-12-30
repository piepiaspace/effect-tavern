// A card's companion reads what its turn made public, whatever its card declares: driven through the real probes, on the
// automatic run, on demand, on a rerun and standalone, beside a built-in role that reads the branch.
import { it } from "@effect/vitest"
import { fake, type FakeCall } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { BUILTIN_AGENTS, cardAgents, resolveAgents, type AgentDefinition } from "../src/agents/index.ts"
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

const worldkeeper = BUILTIN_AGENTS.find((d) => d.id === "builtin:worldkeeper")!
const arbiter: AgentDefinition = {
  ...worldkeeper,
  id: "arbiter",
  name: "Arbiter",
  capabilities: [
    {
      id: "inspect",
      label: "Read everything",
      enabled: "default",
      capabilities: (["lore", "history", "notes", "state"] as const).map((kind) => ({ kind })),
    },
  ],
  works: { product: worldkeeper.works.product },
}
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
const reads = (o: FakeCall) => JSON.stringify(o.prompt.filter((m) => m.role === "tool"))
const holds = (text: string, secrets: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, text.includes(v)]))
const all = (of: object, value: boolean) => Object.fromEntries(Object.keys(of).map((k) => [k, value]))

const play = (agentRef: string, inputPhase?: "postState") => {
  const seen: string[] = []
  let at: readonly [number, number] = [0, 0]
  let refuse = false
  const card = {
    ...chat,
    agents: [arbiter],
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
    theaters: [{ id: "witness", text: "A witness statement.", agentRef, ...(inputPhase && { inputPhase }) }],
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
    agents: () =>
      resolveAgents({ [worldkeeper.id]: { packs: { inspect: true, recall: false } } }, [
        ...BUILTIN_AGENTS,
        ...cardAgents(chat.id, [arbiter]),
      ]),
    model: () =>
      fake((o) => {
        if (o.prompt.some((m) => m.role === "tool")) {
          seen.push(reads(o))
          return { text: "", toolCalls: [{ name: "commit", input: { witness: "I saw it." } }] }
        }
        const stage = readStage(o)
        if (stage.phase === "lookup")
          return { text: JSON.stringify({ deliver: ["card:door"], recallNotes: ["token"] }) }
        if (stage.phase === "narrate") return { text: "Nothing stirs." }
        if (stage.phase !== "record") return defaultAnswer(stage)
        if (refuse) throw new Error("away")
        const offered = new Set(o.tools?.map((x) => x.name))
        return { text: "", toolCalls: probes(...at).filter((c) => offered.has(c.name)) }
      }),
  })
  const root = laid(session, { text: PRIVATE.past }).node!.id
  for (const [key, body] of [
    ["ledger", PRIVATE.note],
    ["token", PUBLIC.note],
  ])
    committed(session.perform({ kind: "setNote", node: root, key, summary: key, body }))
  const chapter = laid(session, { text: PUBLIC.present }, root, { boundary: true }).node!.id
  at = [root, chapter]
  return { session, seen, chapter, away: (next: boolean) => void (refuse = next) }
}

it.effect("a companion's probes reach only what the turn told, on every way a theater runs", () =>
  Effect.gen(function* () {
    const { session, seen, chapter, away } = play("arbiter", "postState")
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
      assert.deepEqual(holds(text, PUBLIC), all(PUBLIC, true))
      assert.match(text, /whole/)
    }
  }),
)

it.effect("a built-in role still reads the branch and its library", () =>
  Effect.gen(function* () {
    const { session, seen, chapter } = play(worldkeeper.id, "postState")
    yield* outcome(session.perform({ kind: "advance", parent: chapter, input: { text: "Listen." } }))
    assert.deepEqual(holds(seen[0], PRIVATE), all(PRIVATE, true))
  }),
)

it.effect("a theater of the scene is given no state to look at, companion or built-in", () =>
  Effect.forEach(
    ["arbiter", worldkeeper.id],
    (agentRef) =>
      Effect.gen(function* () {
        const { session, seen, chapter } = play(agentRef)
        const run = { kind: "advance", parent: chapter, input: { text: "Listen." } } as const
        const turn = yield* outcome(session.perform(run))
        const again = { kind: "runStage", node: turn.id, stage: "theater", product: ProductId.make("witness") } as const
        yield* Stream.runDrain(session.perform(again))
        assert.equal(seen.length, 2)
        for (const text of seen) {
          assert.match(text, /knock three times/)
          assert.doesNotMatch(text, /state_read|whole|the captain lied/)
        }
      }),
    { discard: true },
  ),
)

it.effect("a turn that opens a chapter shows its companion no earlier turn", () =>
  Effect.gen(function* () {
    const { session, seen, chapter } = play("arbiter")
    const only = laid(session, { text: "A new book." }, chapter, { boundary: true }).node!.id
    yield* Stream.runDrain(
      session.perform({ kind: "runStage", node: only, stage: "theater", product: ProductId.make("witness") }),
    )
    assert.equal(seen.length, 1)
    assert.doesNotMatch(seen[0], /harbour|kraken|jade|ledger/)
  }),
)

it.effect("called alone, a companion reads the turns it is handed and none of the notes", () =>
  Effect.gen(function* () {
    const run = (agentRef: string) =>
      Effect.gen(function* () {
        const seen: string[] = []
        const model = fake((o) => {
          if (o.prompt.some((m) => m.role === "tool")) {
            seen.push(reads(o))
            return { text: "", toolCalls: [{ name: "commit", input: { witness: "Yes." } }] }
          }
          const offered = new Set(o.tools?.map((t) => t.name))
          return { text: "", toolCalls: probes(1, 2).filter((c) => offered.has(c.name)) }
        })
        yield* executeTheater({
          execution: "agent",
          theater: { id: ProductId.make("witness"), text: "A witness statement.", agentRef },
          mode: "demand",
          scene: { kind: "prose", prose: "Quiet." },
          context: {},
          turns: [
            { id: 1, prose: PRIVATE.past },
            { id: 2, prose: PUBLIC.present },
          ],
          notes: [{ key: "ledger", summary: "ledger", text: PRIVATE.note, turnRefs: [1] }],
        }).pipe((run) =>
          routed(run, {
            model,
            cardId: chat.id,
            agents: () => resolveAgents({}, [...BUILTIN_AGENTS, ...cardAgents(chat.id, [arbiter])]),
          }),
        )
        return holds(seen.join(), { note: PRIVATE.note, past: PRIVATE.past })
      })
    const companion = yield* run("arbiter")
    const builtIn = yield* run(worldkeeper.id)
    assert.deepEqual(companion, { note: false, past: true })
    assert.deepEqual(builtIn, { note: true, past: true })
  }),
)
