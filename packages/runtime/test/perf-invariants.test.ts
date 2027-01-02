import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, fakeDecision, fakeText, type FakeCall } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { canonicalJson } from "../src/canonical-json.ts"
import { assemble, prepareCard, type PreparedCard } from "../src/assembly.ts"
import { windowBudget } from "../src/budget.ts"
import { DREAM } from "../src/context-engine/prompts.ts"
import { derivedFor, makeTurnMemoCore } from "../src/derived.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn as TurnOf } from "../src/journal.ts"
import type { Rows } from "../src/layer.ts"
import { mediaIndexOf } from "../src/media-index.ts"
import { makeSession, outcome } from "../src/session.ts"
import { createStarterPack } from "../src/starter-pack.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat, full } from "./cards/index.ts"

test("canonicalJson() matches JSON.stringify/parse sorted output for edge cases", () => {
  // oxlint-disable-next-line no-sparse-arrays -- sparse array fixture to verify canonicalJson() parity with JSON.stringify.
  const sparse: unknown[] = [1, , 3]
  const withToJson = { b: new Date(0), a: { toJSON: () => ({ y: 2, x: 1, z: undefined }) } }
  const cases: unknown[] = [
    null,
    true,
    false,
    0,
    -0,
    42.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    'hello\n"world"中文',
    { z: 1, a: undefined, m: () => {}, b: [undefined, () => {}, 2, null] },
    sparse,
    withToJson,
    { boxed: [new Number(7), new String("hi"), new Boolean(false)] },
  ]
  for (const value of cases) {
    const parsed = JSON.parse(JSON.stringify(value))
    const expected = JSON.stringify(parsed, (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    )
    assert.equal(canonicalJson(value), expected)
  }
  assert.throws(() => canonicalJson(undefined), TypeError)
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  assert.throws(() => canonicalJson(cyclic), TypeError)
})

test("derived incremental gated() stays accurate across multi-turn paths, amendments, and lore edits", () => {
  type Turn = TurnOf
  let nextId = 0
  const mkTurn = (parent: NodeId | null, patch: Partial<Turn> = {}): Turn => ({
    id: NodeId.make(nextId++),
    parent,
    input: { text: "go" },
    read: [],
    deliveries: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: "ok" }],
    theaters: {},
    ...patch,
  })

  const core = makeTurnMemoCore()
  const policy = () => ({ ...windowBudget(), ceiling: 1000, stride: 1 })
  const A1 = assemble(prepareCard(full, 0), {})
  const D1 = derivedFor(core, A1, policy)

  const bond = (value: number) => [{ op: "replace" as const, path: "/bond", value }]
  const t0 = mkTurn(null, {
    record: { patches: bond(4), events: [] },
    read: [
      { id: "secret", layer: 1 },
      { id: "secret", layer: 2 },
    ],
  })
  const t1 = mkTurn(t0.id, { record: { patches: bond(8), events: [] } })
  const t2 = mkTurn(t1.id, { record: { patches: bond(3), events: [] } })
  const path = [t0, t1, t2]

  const loreOf = (d: ReturnType<typeof D1.at>, extra?: readonly { id: string; layer: number }[]) =>
    d.gated(extra).lore as Record<string, unknown>

  // Warm cache on full path and prefix
  assert.deepEqual(loreOf(D1.at([t0])).secret, { since: 1, shown: 1, floor: 1 })
  assert.deepEqual(loreOf(D1.at(path)).secret, { since: 3, shown: 1, floor: 2 })
  // Extra disclosure in current turn counts as since=0, shown+1
  assert.deepEqual(loreOf(D1.at(path), [{ id: "secret", layer: 2 }]).secret, { since: 0, shown: 2, floor: 2 })

  // Amending an ancestor turn invalidates descendant gate prefix
  const t1Cold = { ...t1, record: { patches: bond(3), events: [] } }
  assert.deepEqual(loreOf(D1.at([t0, t1Cold, t2])).secret, { since: 3, shown: 1, floor: 1 })

  // Editing lore on the card invalidates gate table even with the same mechanicsKey
  const editedCard = {
    ...full,
    lore: full.lore.map((e) =>
      e.id === "secret" ? { ...e, unlock: [{ all: [] }, { path: "bond", op: "gte" as const, value: 99 }] } : e,
    ),
  }
  const A2 = assemble(prepareCard(editedCard, 0), {})
  const D2 = derivedFor(core, A2, policy)
  assert.equal(A2.mechanicsKey, A1.mechanicsKey)
  assert.deepEqual(loreOf(D2.at(path)).secret, { since: 3, shown: 1, floor: 1 })
})

test("derived gated() and lore.counters() preserve own-property lookup for __proto__ lore ID", () => {
  const card = {
    ...full,
    lore: [
      {
        id: "__proto__",
        title: "Proto",
        layers: ["layer 1"],
        unlock: [{ all: [] }],
      },
    ],
  }
  const A = assemble(prepareCard(card, 0), {})
  const D = derivedFor(makeTurnMemoCore(), A, () => ({ ...windowBudget(), ceiling: 1000, stride: 1 }))
  const gated = D.at([]).gated()
  const lore = gated.lore as Record<string, unknown>
  assert.equal(Object.hasOwn(lore, "__proto__"), true)
  assert.deepEqual(lore["__proto__"], { since: Infinity, shown: 0, floor: 1 })
})

const trackAssemble = (prepared: PreparedCard) => {
  let count = 0
  const tracked: PreparedCard = {
    ...prepared,
    get cardMechanicsKey() {
      count++
      return prepared.cardMechanicsKey
    },
  }
  return { prepared: tracked, calls: () => count }
}

test("openRun, prepareMotifs, and prepareDream reuse cachedAssembly and mediaIndexOf when prepared and rows stay unchanged", async () => {
  const tracked = trackAssemble(prepareCard({ ...chat, state: undefined, theaters: [] }, 0))
  const pack = { ...createStarterPack(), theaters: [], lexicon: [], polish: { echo: true } }
  const isDream = (call: FakeCall) => fakeText(call.prompt.at(-1)!).endsWith(DREAM)
  const model = fake((call) => {
    if (isDream(call)) return { text: JSON.stringify({ notes: [] }) }
    const doc = readStage(call)
    if (doc.phase === "direct") return { text: JSON.stringify({ motifs: ["metal light"] }) }
    return { text: "The harbor lanterns flickered in the fog." }
  })
  const s = makeSession({
    card: () => tracked.prepared,
    // Return a fresh structurally equivalent Rows object on every read to verify sameRows cache hits.
    rows: () => ({ pack }),
    decision: () => fakeDecision(() => ({})),
    model: () => model,
  })

  const A0 = s.assembly()
  const index0 = mediaIndexOf(A0)
  assert.equal(tracked.calls(), 1)

  const advance = (parent: NodeId | null, text: string) =>
    Effect.runPromise(outcome(s.perform({ kind: "advance", parent, input: { text } })))

  const t1 = await advance(null, "turn 1")
  const t2 = await advance(t1.id, "turn 2")
  assert.equal(
    s.prepareMotifs(t2.id, () => true),
    undefined,
  )
  const t3 = await advance(t2.id, "turn 3")

  const motifsStream = s.prepareMotifs(t3.id, () => true)
  assert.ok(motifsStream)
  await Effect.runPromise(Stream.runDrain(motifsStream))

  const dreamStream = s.prepareDream(t3.id, true)
  assert.ok(dreamStream)
  await Effect.runPromise(Stream.runDrain(dreamStream))
  assert.equal(s.prepareDream(t3.id), undefined)

  assert.equal(tracked.calls(), 1)
  assert.equal(s.assembly(), A0)
  assert.equal(mediaIndexOf(s.assembly()), index0)
})

test("mid-run card and row edits invalidate cachedAssembly for future runs without mutating in-flight run snapshots", async () => {
  const cardWithRule = (rule: string) => ({
    ...full,
    state: {
      ...full.state!,
      schema: {
        ...full.state!.schema,
        properties: {
          ...(full.state!.schema.properties as Record<string, Record<string, unknown>>),
          hp: {
            ...(full.state!.schema.properties as Record<string, Record<string, unknown>>).hp,
            "x-prompt": rule,
          },
        },
      },
    },
  })

  const p1 = trackAssemble(prepareCard(cardWithRule("ORIGINAL_RECORD_RULE"), 0))
  const p2 = trackAssemble(prepareCard(cardWithRule("EDITED_RECORD_RULE"), 0))
  let currentPrepared = p1.prepared
  let currentRows: Rows = { names: { user: "Alice" } }
  let editedMidRun = false
  let assemblyAfterMidRunEdit: ReturnType<typeof s.assembly> | undefined
  const recordPrompts: string[] = []

  const model = fake((call) => {
    const doc = readStage(call)
    const prompt = call.prompt.map(fakeText).join("\n")
    if (doc.phase === "narrate" && !editedMidRun) {
      editedMidRun = true
      currentPrepared = p2.prepared
      currentRows = { names: { user: "Bob" } }
      assemblyAfterMidRunEdit = s.assembly()
    }
    if (doc.phase === "record") {
      recordPrompts.push(prompt)
    }
    return doc.phase === "narrate" ? { text: "A quiet step down the pier." } : defaultAnswer(doc, { options: [] })
  })

  const s = makeSession({
    card: () => currentPrepared,
    rows: () => currentRows,
    model: () => model,
  })

  const A1 = s.assembly()
  const index1 = mediaIndexOf(A1)
  assert.equal(p1.calls(), 1)
  assert.equal(p2.calls(), 0)

  const t1 = await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: null, input: { text: "first" } })))
  assert.equal(editedMidRun, true)
  assert.ok(assemblyAfterMidRunEdit)
  assert.notEqual(assemblyAfterMidRunEdit, A1)
  assert.notEqual(mediaIndexOf(assemblyAfterMidRunEdit), index1)
  assert.equal(p1.calls(), 1)
  assert.equal(p2.calls(), 1)
  // Run 1's record stage must still observe its frozen pre-edit Assembly and RunSnapshot.
  assert.equal(recordPrompts.length, 1)
  assert.match(recordPrompts[0], /ORIGINAL_RECORD_RULE/)
  assert.doesNotMatch(recordPrompts[0], /EDITED_RECORD_RULE/)

  // Run 2 reuses the invalidated Assembly built after the mid-run edit and sees the new card.
  const index2 = mediaIndexOf(assemblyAfterMidRunEdit)
  const t2 = await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: t1.id, input: { text: "second" } })))
  assert.equal(p2.calls(), 1)
  assert.equal(s.assembly(), assemblyAfterMidRunEdit)
  assert.equal(mediaIndexOf(s.assembly()), index2)
  assert.equal(recordPrompts.length, 2)
  assert.match(recordPrompts[1], /EDITED_RECORD_RULE/)
  assert.doesNotMatch(recordPrompts[1], /ORIGINAL_RECORD_RULE/)

  // Row-only edit invalidates cachedAssembly on the next run; equivalent rows hit cache again.
  currentRows = { names: { user: "Carol" } }
  const t3 = await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: t2.id, input: { text: "third" } })))
  const A3 = s.assembly()
  const index3 = mediaIndexOf(A3)
  assert.equal(p2.calls(), 2)
  assert.notEqual(A3, assemblyAfterMidRunEdit)
  assert.notEqual(index3, index2)

  currentRows = { names: { user: "Carol" } }
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: t3.id, input: { text: "fourth" } })))
  assert.equal(p2.calls(), 2)
  assert.equal(s.assembly(), A3)
  assert.equal(mediaIndexOf(s.assembly()), index3)
})

test("in-place Rows mutations and fixed-card theater toggles invalidate cachedAssembly", () => {
  const card = { ...full, theaters: full.theaters?.map((t) => ({ ...t })) }
  const rows: Rows = { pack: createStarterPack() }
  const s = makeSession({
    card,
    rows: () => rows,
    model: () => fake(() => ({ text: "ok" })),
  })

  const a1 = s.assembly()
  assert.equal(s.assembly(), a1)

  rows.pack = undefined
  const a2 = s.assembly()
  assert.notEqual(a2, a1)
  assert.equal(s.assembly(), a2)

  if (card.theaters?.length) {
    card.theaters[0].on = !card.theaters[0].on
    const a3 = s.assembly()
    assert.notEqual(a3, a2)
    assert.equal(s.assembly(), a3)
  }
})
