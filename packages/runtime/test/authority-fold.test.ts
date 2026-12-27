// A write by anyone but card.logic is stored as it was given and completed again wherever it folds
// (state-authority.ts `foldOthers`): a whole replace stays whole across a union boundary, an item added or removed stays
// an array op, and what card.logic owns under a rewritten container is what card.logic last wrote, however late that was.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, type FakeReply } from "@effect-tavern/provider"
import { Effect, Stream, type Schema } from "effect"
import type { Card } from "../src/card.ts"
import { makeSession } from "../src/session.ts"
import { committed, laid } from "../support/perform.ts"
import { plain } from "../support/rows.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { chat } from "./cards/index.ts"
import { initial, schema } from "./cards/beasts.ts"

const run = (events: Stream.Stream<unknown, unknown>) => Effect.runPromise(Stream.runDrain(events))
const at = (patch: Record<string, unknown>): Schema.Json => ({ ...initial, ...patch })

/** A story on the shared schema: record answers `draft`; card.logic as given, none by default. */
const story = (draft: () => unknown = () => ({}), logic?: string) => {
  const model = fake((o): FakeReply => {
    const doc = readStage(o)
    return doc.phase === "record" ? { text: JSON.stringify(draft()) } : defaultAnswer(doc)
  })
  const card: Card = { ...chat, state: { schema, initial }, ...(logic && { logic }) }
  return makeSession({
    card,
    rows: () => plain,
    model: () => ({ ...model, tools: false }),
    preparePure: bunPreparePure,
  })
}

test("a player's whole replace is kept as given, and card.logic's write landed later on an ancestor stands under it", async () => {
  let draft: unknown = {}
  // card.logic's normalize wounds the wolf when record notes it
  const S = story(
    () => draft,
    'export function normalize(n) { if (n.boss && n.note === "wound") n.boss.hp = 3; return n }',
  )
  const root = laid(S, { text: "A wolf.", patches: [{ op: "replace", path: "/boss", value: { name: "Wolf", hp: 9 } }] })
    .node!.id
  await run(S.perform({ kind: "advance", parent: root, input: { text: "Watch." } }))
  const turn = S.log.head!
  const child = laid(S, { text: "It circles." }, turn).node!.id
  const rename = { op: "replace", path: "/boss", value: { name: "Old Wolf" } } as const
  committed(S.perform({ kind: "setField", node: child, patches: [rename] }))
  assert.deepEqual(S.node(child).state, at({ boss: { name: "Old Wolf", hp: 9 } }))
  assert.deepEqual(S.log.nodes.get(child)!.amendments?.at(-1), { kind: "setField", patches: [rename] })
  // record again on the turn before it, its normalize wounding the wolf after the child renamed it: the rename keeps it
  draft = { state: { note: "wound" } }
  await run(S.perform({ kind: "runStage", node: turn, stage: "record" }))
  assert.deepEqual(S.node(turn).state, at({ boss: { name: "Wolf", hp: 3 }, note: "wound" }))
  assert.deepEqual(S.node(child).state, at({ boss: { name: "Old Wolf", hp: 3 }, note: "wound" }))
  // set to null by the player, the wolf takes its hp with it
  committed(S.perform({ kind: "setField", node: child, patches: [{ op: "replace", path: "/boss", value: null }] }))
  assert.deepEqual(S.node(child).state, at({ boss: null, note: "wound" }))
})

test("a replace that restated an owned value brings a wolf an ancestor took away back with its default, not the old value", () => {
  const S = story()
  const root = laid(S, { text: "A wolf.", patches: [{ op: "replace", path: "/boss", value: { name: "Wolf", hp: 9 } }] })
    .node!.id
  const child = laid(S, { text: "It circles." }, root).node!.id
  const rename = { op: "replace", path: "/boss", value: { name: "Old Wolf", hp: 9 } } as const
  committed(S.perform({ kind: "setField", node: child, patches: [rename] }))
  committed(S.perform({ kind: "setField", node: root, patches: [{ op: "replace", path: "/boss", value: null }] }))
  assert.deepEqual(S.node(root).state, at({ boss: null }))
  assert.deepEqual(S.node(child).state, at({ boss: { name: "Old Wolf", hp: 100 } }))
})

test("an item removed or added by the player is an array op, its owned values moving with it", () => {
  const S = story()
  const enemies = [
    { name: "a", hp: 1 },
    { name: "b", hp: 2 },
  ]
  const root = laid(S, { text: "Two.", patches: [{ op: "replace", path: "/enemies", value: enemies }] }).node!.id
  const ops = [
    { op: "remove", path: "/enemies/0" },
    { op: "add", path: "/enemies/-", value: { name: "c" } },
  ] as const
  committed(S.perform({ kind: "setField", node: root, patches: [...ops] }))
  assert.deepEqual(S.node(root).state, at({ enemies: [enemies[1], { name: "c", hp: 10 }] }))
  assert.deepEqual(S.log.nodes.get(root)!.amendments?.at(-1), { kind: "setField", patches: ops })
})

test("record with no normalize brings a container into being and edits and appends a list, its owned values completed", async () => {
  let draft: unknown = { state: { boss: { name: "Wolf" } } }
  const S = story(() => draft)
  const root = laid(S, {
    text: "Wolves.",
    patches: [
      {
        op: "replace",
        path: "/enemies",
        value: [
          { name: "a", hp: 1 },
          { name: "b", hp: 2 },
        ],
      },
    ],
  }).node!.id
  await run(S.perform({ kind: "advance", parent: root, input: { text: "Look." } }))
  const first = S.node(S.log.head!)
  assert.equal(first.turn.stages?.record?.error, undefined)
  assert.deepEqual((first.state as { boss: unknown }).boss, { name: "Wolf", hp: 100 })

  draft = { state: { enemies: [{ name: "A" }, { name: "b" }, { name: "c" }] } }
  await run(S.perform({ kind: "advance", input: { text: "Strike." } }))
  assert.deepEqual((S.node(S.log.head!).state as { enemies: unknown }).enemies, [
    { name: "A", hp: 1 },
    { name: "b", hp: 2 },
    { name: "c", hp: 10 },
  ])

  // a draft that shortens the list cannot say which item went: refused, and the state keeps them all
  draft = { state: { enemies: [{ name: "b" }] } }
  await run(S.perform({ kind: "advance", input: { text: "One falls." } }))
  const head = S.node(S.log.head!)
  assert.match(String(head.turn.stages?.record?.error), /enemies: .*shortens or reorders/)
  assert.equal((head.state as { enemies: unknown[] }).enemies.length, 3)
})

const branch = (kind: string, extra: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: { kind: { const: kind }, ...extra },
  required: ["kind", ...required],
  additionalProperties: false,
})
const armory: Card = {
  ...chat,
  state: {
    schema: {
      type: "object",
      properties: {
        gear: {
          oneOf: [
            branch("sword", { hilt: { type: "string" } }),
            branch("bow", { arrows: { type: "integer" } }, ["arrows"]),
          ],
        },
      },
      required: ["gear"],
    },
    initial: { gear: { kind: "sword" } },
  },
  logic: 'export function act(s) { return { state: { gear: { ...s.gear, hilt: "oak" } } } }',
}

test("a player's replace across a union branch stays whole: an ancestor's later write into the old branch never tears it", () => {
  const S = makeSession({
    card: armory,
    rows: () => ({}),
    model: () => fake(() => ({ text: "" })),
    preparePure: bunPreparePure,
  })
  const root = laid(S, { text: "The armory." }).node!.id
  const child = laid(S, { text: "A bow." }, root).node!.id
  const bow = { op: "replace", path: "/gear", value: { kind: "bow", arrows: 10 } } as const
  committed(S.perform({ kind: "setField", node: child, patches: [bow] }))
  assert.deepEqual(S.log.nodes.get(child)!.amendments?.at(-1), { kind: "setField", patches: [bow] })
  committed(S.perform({ kind: "setField", node: root, patches: [{ op: "add", path: "/gear/hilt", value: "oak" }] }))
  assert.deepEqual(S.node(root).state, { gear: { kind: "sword", hilt: "oak" } })
  assert.deepEqual(S.node(child).state, { gear: { kind: "bow", arrows: 10 } })
  assert.ok(S.detail(child).sources.every((s) => s.dropped === undefined))
})

test("a start field the player sets on the greeting is completed like any write that is not card.logic's", () => {
  const start = {
    ...schema,
    properties: { ...schema.properties, boss: { ...schema.properties.boss, "x-start": true } },
  }
  const card: Card = { ...chat, state: { schema: start, initial }, greetings: [{ text: "A den." }] }
  const S = makeSession({
    card,
    rows: () => plain,
    model: () => fake(() => ({ text: "" })),
    preparePure: bunPreparePure,
  })
  // the player names the wolf and cannot give it card.logic's hp: it takes its default
  const boss = { op: "replace", path: "/boss", value: { name: "Wolf" } } as const
  const root = committed(S.perform({ kind: "greet", patches: [boss] })).node!.id
  assert.deepEqual(S.node(root).state, at({ boss: { name: "Wolf", hp: 100 } }))
  assert.throws(
    () => committed(S.perform({ kind: "greet", patches: [{ ...boss, value: { name: "Wolf", hp: 1 } }] })),
    /hp.*card\.logic alone/,
  )
})
