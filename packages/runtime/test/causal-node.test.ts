// A node's facts by source (#348): its pre, its record, then its amendments, folded in that order over its parent.
// Each source is stored as it was given: a record rerun replaces the record alone, a field card.logic owns is
// written by card.logic alone, and every action draws its own seed from the node's counter.
import { committed, laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { fake } from "@effect-tavern/provider"
import { Effect, type JsonPatch, Stream } from "effect"
import { test } from "vite-plus/test"
import type { Card } from "../src/card.ts"
import * as Log from "../src/log.ts"
import { makeSession, outcome, type Store, type Turn } from "../src/session.ts"
import { actSeed, foldTurn } from "../src/turn-fold.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

/** A shop: card.logic holds the purse; the potions and the mood are anyone's to write. */
const shop: Card = {
  ...chat,
  passages: [],
  state: {
    schema: {
      type: "object",
      properties: {
        purse: {
          type: "object",
          properties: { gold: { type: "integer", minimum: 0, "x-authority": "logic" } },
          required: ["gold"],
        },
        potions: { type: "integer", minimum: 0 },
        mood: { type: "string" },
        luck: { type: "integer", "x-authority": "logic" },
      },
      required: ["purse", "potions", "mood", "luck"],
    },
    initial: { purse: { gold: 20 }, potions: 3, mood: "calm", luck: 0 },
  },
  logic: `
    export function act(state, action, env) {
      if (action.type === "buy") {
        return {
          state: { ...state, purse: { gold: state.purse.gold - 5 }, potions: state.potions + 1 },
          events: ["bought"],
        }
      }
      return { state: { ...state, luck: Math.floor(env.random() * 1000000) }, events: ["rolled"] }
    }
  `,
}

type Shop = { purse: { gold: number }; potions: number; mood: string; luck: number }

const shopSession = (draft: () => unknown, store?: Store) =>
  makeSession({
    card: shop,
    execution: () => ({ record: "direct" }),
    rows: () => plain,
    model: () =>
      fake((o) => {
        const d = readStage(o)
        return d.phase === "record" ? { text: JSON.stringify(draft()) } : defaultAnswer(d)
      }),
    preparePure: bunPreparePure,
    ...(store && { store }),
  })

const run = <A>(events: Stream.Stream<A, unknown>) => Effect.runPromise(Stream.runDrain(events))

test("the fold reads pre, then record, then each amendment in turn; an op that no longer applies is passed over", () => {
  const prev = { potions: 3, mood: "calm" }
  const fold = foldTurn(prev, {
    input: { text: "go" },
    pre: { patches: [{ op: "replace", path: "/potions", value: 4 }], events: ["opened"] },
    record: { patches: [{ op: "replace", path: "/potions", value: 9 }], events: ["counted"] },
    amendments: [
      { kind: "setField", patches: [{ op: "replace", path: "/potions", value: 0 }] },
      {
        kind: "act",
        seed: 1,
        type: "buy",
        patches: [{ op: "replace", path: "/potions", value: 1 }],
        events: ["bought"],
      },
      { kind: "migrated", patches: [{ op: "remove", path: "/gone" }] },
    ],
  })
  assert.deepEqual(fold.pre, { potions: 4, mood: "calm" })
  assert.deepEqual(fold.state, { potions: 1, mood: "calm" })
  assert.deepEqual(fold.events, ["opened", "counted", "bought"])
  assert.deepEqual(fold.post, ["counted", "bought"]) // a turn with input read its pre's events at its own gate
  assert.deepEqual(prev, { potions: 3, mood: "calm" })
})

test("a field set by hand, then a purchase: the purchase reads the set value, and a record rerun keeps both", async () => {
  let draft: unknown = { state: { mood: "tense" } }
  const S = shopSession(() => draft)
  laid(S, { text: "The shop." })
  const t = await Effect.runPromise(outcome(S.perform({ kind: "advance", input: { text: "I look around." } })))
  committed(S.perform({ kind: "setField", node: t.id, patches: [{ op: "replace", path: "/potions", value: 0 }] }))
  committed(S.perform({ kind: "act", node: t.id, action: { type: "buy" } }))
  const state = () => S.node(t.id).state as Shop
  assert.deepEqual([state().potions, state().purse.gold, state().mood], [1, 15, "tense"])
  const amendments = JSON.stringify(S.log.nodes.get(t.id)!.amendments)
  assert.deepEqual(
    S.log.nodes.get(t.id)!.amendments?.map((a) => a.kind),
    ["setField", "act"],
  )

  // record again, now writing the potions too: the hand and the purchase still come after it
  draft = { state: { mood: "wary", potions: 7 } }
  await run(S.perform({ kind: "runStage", node: t.id, stage: "record" }))
  assert.deepEqual([state().potions, state().purse.gold, state().mood], [1, 15, "wary"])
  assert.ok(S.node(t.id).events.includes("bought"))
  assert.equal(JSON.stringify(S.log.nodes.get(t.id)!.amendments), amendments)
  // record declined: its segment gone, the rest still folds
  await run(S.perform({ kind: "skipStage", node: t.id, stage: "record" }))
  assert.equal(S.log.nodes.get(t.id)!.record, undefined)
  assert.deepEqual([state().potions, state().mood], [1, "calm"])
  assert.deepEqual(
    S.detail(t.id).sources.map((s) => [s.kind, s.act]),
    [
      ["setField", undefined],
      ["act", "buy"],
    ],
  )
})

test("what card.logic owns is refused to record and to the player's hand, by its own path or any path holding it", async () => {
  let draft: unknown = { state: { purse: { gold: 99 } } }
  const S = shopSession(() => draft)
  laid(S, { text: "The shop." })
  const t = await Effect.runPromise(outcome(S.perform({ kind: "advance", input: { text: "I count my coins." } })))
  assert.equal(t.stages?.record?.status, "failed")
  assert.match(t.stages?.record?.error ?? "", /written by card\.logic alone/)
  assert.equal(t.record, undefined)
  const writes: JsonPatch.JsonPatchOperation[] = [
    { op: "replace" as const, path: "/purse/gold", value: 99 },
    { op: "replace" as const, path: "/purse", value: { gold: 99 } },
    { op: "replace" as const, path: "", value: { purse: { gold: 99 }, potions: 3, mood: "calm", luck: 0 } },
  ]
  for (const op of writes)
    assert.throws(
      () => committed(S.perform({ kind: "setField", node: t.id, patches: [op] })),
      /written by card\.logic alone/,
      op.path,
    )
  assert.equal((S.node(t.id).state as Shop).purse.gold, 20)
  draft = { state: { mood: "content" } }
  await run(S.perform({ kind: "runStage", node: t.id, stage: "record" }))
  assert.equal((S.node(t.id).state as Shop).mood, "content")
})

test("every action on a node draws its own seed, kept with it; a reword copies the turn's, a swipe draws anew", async () => {
  const S = shopSession(() => ({}))
  laid(S, { text: "The shop." })
  const t = await Effect.runPromise(
    outcome(S.perform({ kind: "advance", input: { text: "I roll." }, action: { type: "roll" } })),
  )
  committed(S.perform({ kind: "act", node: t.id, action: { type: "roll" } }))
  committed(S.perform({ kind: "act", node: t.id, action: { type: "roll" } }))
  const node = S.log.nodes.get(t.id)!
  const seeds = [node.pre!.act!.seed, ...node.amendments!.map((a) => (a.kind === "act" ? a.seed : -1))]
  assert.deepEqual(seeds, [actSeed(t.id, 1), actSeed(t.id, 2), actSeed(t.id, 3)])
  assert.equal(new Set(seeds).size, 3)
  assert.equal(node.actCount, 3)

  const reworded = await Effect.runPromise(outcome(S.perform({ kind: "reword", node: t.id })))
  assert.deepEqual(reworded.pre, node.pre)
  assert.equal(reworded.amendments, undefined)
  const swiped = await Effect.runPromise(outcome(S.perform({ kind: "swipe", node: t.id })))
  assert.equal(swiped.pre?.act?.seed, actSeed(swiped.id, 1))
  assert.notEqual(swiped.pre?.act?.seed, node.pre!.act!.seed)
})

test("a node keeps its action, its facts and its plan through a restart; a swipe after it rolls the same action", async () => {
  let saved: Log.Snapshot<Turn> | undefined
  const store: Store = {
    read: () => saved,
    write: (_c, log) => {
      saved = Log.snapshot(log)
    },
  }
  const S = shopSession(() => ({ state: { mood: "sure" } }), store)
  laid(S, { text: "The shop." })
  const t = await Effect.runPromise(
    outcome(
      S.perform({
        kind: "advance",
        action: { type: "buy" },
        facts: "The coins ring true.",
        stages: { narrate: false },
      }),
    ),
  )
  const reopened = shopSession(() => ({ state: { mood: "sure" } }), store)
  const kept = reopened.log.nodes.get(t.id)!
  assert.deepEqual(
    [kept.pre?.act?.type, kept.facts, kept.commandStages, kept.frozenPlan?.narrate, kept.proseStatus],
    ["buy", "The coins ring true.", { narrate: false }, "off", "omitted"],
  )
  const swiped = await Effect.runPromise(outcome(reopened.perform({ kind: "swipe", node: t.id })))
  assert.deepEqual(
    [swiped.pre?.act?.type, swiped.facts, swiped.commandStages, (reopened.node(swiped.id).state as Shop).potions],
    ["buy", "The coins ring true.", { narrate: false }, 4],
  )
})
