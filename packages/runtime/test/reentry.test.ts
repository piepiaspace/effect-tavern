import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import { fake } from "@effect-tavern/provider"
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
import { makeSession, outcome, type Store, type Turn } from "../src/session.ts"
import { prepareCard } from "../src/assembly.ts"
import type { Card } from "../src/card.ts"
import { ProductId } from "../src/ids.ts"
import type { Product } from "../src/product.ts"
import { prose } from "../src/journal.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import * as Log from "../src/log.ts"
import { chat } from "./cards/index.ts"

const act = (s: ReturnType<typeof makeSession>) => outcome(s.act(s.log.head, { text: "continue" }))
const again = (node: Turn["id"], stage: "record" | "polish" | "theater") => ({ kind: "runStage" as const, node, stage })
const scene: Product = {
  id: ProductId.make("scene"),
  role: "world",
  on: true,
  shape: { kind: "record", keys: [{ key: "place", type: "text" }] },
  text: "Location",
}
const notes: Product = {
  id: ProductId.make("notes"),
  role: "chronicle",
  on: true,
  shape: { kind: "text" },
  text: "Notes",
}

it.effect("replacing an earlier record refolds exactly its subtree and a bad descendant aborts the write", () =>
  Effect.gen(function* () {
    let place = "forest"
    let card: Card = { ...chat, products: [scene, notes], passages: [] }
    let saved: Log.Snapshot<Turn> | undefined
    const writes: Log.Change<Turn>[] = []
    const store: Store = {
      read: () => saved,
      write: (c, log) => {
        saved = Log.snapshot(log)
        writes.push(c)
      },
    }
    const model = fake((o) => {
      const d = readStage(o)
      if (d.phase === "record")
        return {
          text: "",
          toolCalls: [
            ...(place ? [{ name: "patch_scene", input: { patch: { place } } }] : []),
            { name: "finish_record", input: { notes: "memo" } },
          ],
        }
      return defaultAnswer(d)
    })
    const create = () => makeSession({ card, rows: () => ({}), model: () => model, store })
    const s = create()
    yield* act(s)
    const target = yield* act(s)
    place = ""
    const child = yield* act(s)
    const leaf = yield* act(s)
    s.checkout(target.id)
    place = "harbor"
    card = { ...card, passages: [{ when: { all: [] }, text: "Tomorrow" }] }
    const reloaded = create()
    const events = yield* Stream.runCollect(reloaded.runStage(again(target.id, "record")))
    const amended = events.find((e) => e.kind === "change")
    assert.deepEqual(amended?.invalidated, [child.id, leaf.id])
    assert.equal(reloaded.log.nodes.size, 4)
    assert.equal(reloaded.log.nodes.get(target.id)!.changes.length, 1)
    assert.deepEqual(reloaded.context(leaf.id).world.scene, { place })
    // A card revision retired a readout present only on a descendant in the saved story.
    saved = {
      ...saved!,
      nodes: saved!.nodes.map((t) => (t.id === leaf.id ? { ...t, answers: { retired: "yes" } } : t)),
    }
    const broken = create()
    const before = JSON.stringify(saved)
    writes.length = 0
    const error = yield* Effect.flip(Stream.runDrain(broken.runStage(again(target.id, "record"))))
    assert.equal(error._tag, "tavern/Rejected")
    assert.match(error.message, /do not fold.*retired/)
    assert.equal(JSON.stringify(saved), before)
    assert.ok(writes.every((c) => !c.node))
  }),
)

it.effect("failed and stopped reruns keep the committed journal byte-for-byte and file their calls", () =>
  Effect.gen(function* () {
    const stop = makeSignal()
    let mode: "normal" | "fail" | "stop" = "normal"
    const filed: { node: Turn["id"]; phase: string }[] = []
    const model = fake((o) => defaultAnswer(readStage(o), { notes: "memo" }))
    const s = makeSession({
      card: { ...chat, products: [notes] },
      rows: () => ({}),
      model: (phase) => {
        if (phase === "record" && mode !== "normal") {
          if (mode === "stop") stop.send({ kind: "stop" })
          throw new NoModel()
        }
        return model
      },
      store: {
        read: () => undefined,
        write: (_c, _log, m) => {
          if (m) filed.push(...m.calls.map((c) => ({ node: m.node, phase: c.phase })))
        },
      },
    })
    const t = yield* act(s)
    const before = JSON.stringify(t)
    assert.equal(t.stages?.record?.status, "committed")
    yield* Effect.forEach(["fail", "stop"] as const, (cut) =>
      Effect.gen(function* () {
        mode = cut
        filed.length = 0
        const result = yield* Effect.result(Stream.runDrain(s.runStage(again(t.id, "record"), stop.signal)))
        assert.equal(result._tag, cut === "fail" ? "Failure" : "Success")
        assert.equal(JSON.stringify(s.log.nodes.get(t.id)), before)
        assert.deepEqual(filed, [{ node: t.id, phase: "record" }])
      }),
    )
  }),
)

it.effect("repolish reads the original against today's lexicon and skip restores every word", () =>
  Effect.gen(function* () {
    const text = "他缓缓转身。她微微点头。".repeat(50)
    let pattern = "缓缓"
    const card = () => prepareCard({ ...chat, products: [], lexicon: [{ id: "rule", pattern }] }, 0)
    const model = fake((o) => {
      const d = readStage(o)
      if (d.phase === "narrate") return { text }
      if (d.phase === "polish")
        return { text: JSON.stringify(Object.fromEntries(d.targets.map(([id]) => [id, "灯亮了。"]))) }
      return defaultAnswer(d)
    })
    const s = makeSession({ card, rows: () => ({}), model: () => model })
    const t = yield* act(s)
    assert.equal(t.rawProse, text)
    assert.ok(s.timelineNode(t.id).canUnpolish)
    pattern = "微微"
    const next = yield* outcome(s.runStage(again(t.id, "polish")))
    assert.notEqual(prose(next), prose(t))
    assert.equal(s.detail(t.id).rawProse, text)
    s.skipStage(t.id, "polish")
    assert.equal(s.timelineNode(t.id).prose, text)
    assert.equal(s.detail(t.id).rawProse, undefined)
  }),
)

it.effect("a passage's own record can close and reopen the leaf while preserving its digest", () =>
  Effect.gen(function* () {
    const card: Card = {
      ...chat,
      products: [notes],
      fiction: [],
      rules: {
        fields: [{ path: "clock", type: "int", initial: 0 }],
        actions: [],
        readouts: [
          { id: "time", text: "Time?", options: [{ id: "tick", text: "tick", do: [{ path: "clock", add: 1 }] }] },
        ],
        over: { path: "clock", op: "gte", value: 2 },
      },
      passages: [{ when: { all: [] }, text: "Dawn", digest: ["notes"] }],
    }
    const model = fake((o) => {
      const d = readStage(o)
      return defaultAnswer(d, { notes: d.subject.includes("preceding story transcript") ? "digest" : "scene" })
    })
    const s = makeSession({ card, rows: () => ({}), model: () => model })
    const t = yield* act(s)
    assert.ok(t.passage)
    const next = yield* outcome(s.runStage(again(t.id, "record")))
    assert.equal(next.end, "over")
    s.skipStage(t.id, "record")
    assert.deepEqual([s.timelineNode(t.id).end, s.detail(t.id).products.notes, s.log.nodes.size], ["end", "digest", 2])
  }),
)

it.effect("automatic theaters with a committed result buffer newly enabled products until they all succeed", () =>
  Effect.gen(function* () {
    const product = (id: string): Product => ({
      id: ProductId.make(id),
      role: "theater",
      on: true,
      shape: { kind: "text" },
      text: id,
    })
    let products = [product("first")]
    let attempts = 0
    const model = fake((o) => defaultAnswer(readStage(o), { first: "one", second: "two", third: "three" }))
    const s = makeSession({
      card: () => prepareCard({ ...chat, products }, 0),
      rows: () => ({}),
      model: (phase) => {
        if (phase === "record" && ++attempts === 3) throw new NoModel()
        return model
      },
    })
    const t = yield* act(s)
    assert.equal(t.stages?.theater?.status, "committed")
    products = [...products, product("second"), product("third")]
    const err = yield* Effect.flip(Stream.runDrain(s.runStage(again(t.id, "theater"))))
    assert.ok(err instanceof NoModel)
    assert.equal(JSON.stringify(s.log.nodes.get(t.id)), JSON.stringify(t))
    const node = yield* outcome(s.runStage(again(t.id, "theater")))
    assert.deepEqual(node.products, { first: "one", second: "two", third: "three" })
    products = [...products, { ...product("closed"), when: { any: [] } }]
    const events = yield* Stream.runCollect(s.runStage(again(t.id, "theater")))
    assert.ok(events.every((e) => e.kind !== "change"))
  }),
)

it.effect("a rule ending can be taken back to the exact interrupted prose end after reopening the story", () =>
  Effect.forEach(
    ["stopped", "truncated"] as const,
    (end) =>
      Effect.gen(function* () {
        const card: Card = {
          ...chat,
          products: [scene, notes],
          rules: { ...chat.rules, over: { path: "world.scene.place", is: "harbor" } },
        }
        const model = fake((o) => defaultAnswer(readStage(o), { scene: { place: "harbor" }, notes: "memo" }))
        const opening = makeSession({ card, model: () => model, rows: () => ({}) }).greet({ text: "draft" }).node!.turn
        const partial: Turn = {
          ...opening,
          input: { text: "continue" },
          end,
          ...(end === "truncated" && { stages: { narrate: { status: "failed" as const, error: "cut" } } }),
        }
        let saved: Log.Snapshot<Turn> = { nodes: [partial], head: partial.id }
        const load = () =>
          makeSession({
            card,
            model: () => model,
            rows: () => ({}),
            store: {
              read: () => saved,
              write: (_c, log) => {
                saved = Log.snapshot(log)
              },
            },
          })
        const recorded = yield* outcome(load().runStage(again(partial.id, "record")))
        assert.equal(recorded.end, "over")
        load().skipStage(partial.id, "record")
        assert.equal(saved.nodes[0].end, end)
        assert.deepEqual(saved.nodes[0].stages?.narrate, partial.stages?.narrate)
      }),
    { discard: true },
  ),
)

it.effect("repairing a failed automatic theater by name commits its product and stage in the same write", () =>
  Effect.gen(function* () {
    const id = ProductId.make("aside")
    let fail = true
    const writes: Log.Change<Turn>[] = []
    const model = fake((o) => {
      const stage = readStage(o)
      if (stage.phase === "record" && fail) throw new Error("declined")
      return defaultAnswer(stage, { aside: "a word" })
    })
    const s = makeSession({
      card: { ...chat, products: [{ id, role: "theater", text: "aside", shape: { kind: "text" }, on: true }] },
      rows: () => ({}),
      model: () => model,
      store: { read: () => undefined, write: (c) => writes.push(c) },
    })
    const node = yield* act(s)
    assert.deepEqual(node.stages?.theater?.failedProducts, [id])
    fail = false
    writes.length = 0
    const events = yield* Stream.runCollect(
      s.runStage({ kind: "runStage", stage: "theater", node: node.id, product: id }),
    )
    assert.equal(events.filter((e) => e.kind === "change").length, 1)
    assert.equal(writes.length, 1)
    assert.deepEqual(
      [writes[0].node?.products[id], writes[0].node?.stages?.theater],
      ["a word", { status: "committed" }],
    )
  }),
)

it.effect("edit and reword land before their own record can end the story", () =>
  Effect.gen(function* () {
    const card: Card = {
      ...chat,
      products: [scene, notes],
      rules: { ...chat.rules, over: { path: "world.scene.place", is: "harbor" } },
    }
    let fail = false
    const model = fake((o) => defaultAnswer(readStage(o), { scene: { place: "harbor" }, notes: "memo" }))
    const s = makeSession({
      card,
      rows: () => ({}),
      model: (phase) => {
        if (phase === "record" && fail) throw new NoModel()
        return model
      },
    })
    const opening = s.greet({ text: "Opening" }).node!.id
    const closed = yield* outcome(s.runStage(again(opening, "record")))
    assert.equal(closed.beforeOver, "end")
    const edited = yield* outcome(s.edit(opening, { text: "New opening" }))
    assert.deepEqual([edited.end, edited.beforeOver, edited.changes, edited.products], ["end", undefined, [], {}])
    const base = yield* act(s)
    assert.equal(base.end, "over")
    fail = true
    yield* Effect.forEach(
      [s.reword(base.id), s.edit(base.id, { text: "Different" })],
      (stream) =>
        Effect.gen(function* () {
          const events = yield* Stream.runCollect(stream)
          const landed = events.find((e) => e.kind === "change")?.node?.turn
          assert.deepEqual(
            [landed?.end, landed?.beforeOver, landed?.changes, landed?.answers],
            ["end", undefined, [], {}],
          )
          const sibling = s.log.nodes.get(s.log.head!)!
          assert.deepEqual([sibling.end, sibling.stages?.record?.code], ["end", "no-model"])
          yield* act(s)
        }),
      { discard: true },
    )
  }),
)

it.effect("retired ancestor readouts reject every stage re-entry without a write or model call", () =>
  Effect.gen(function* () {
    const card: Card = {
      ...chat,
      passages: [{ when: { all: [] }, text: "Later" }],
      products: [{ ...notes, role: "theater" }],
    }
    const original = makeSession({ card, rows: () => ({}), model: () => fake(() => ({ text: "line" })) })
    const root = original.greet({ text: "opening" }).node!.turn
    const { node: child } = Log.add(original.log, { ...root, parent: root.id, input: { text: "continue" } })[1]
    const broken = makeSession({
      card,
      rows: () => ({}),
      model: () => assert.fail("unreadable scene called a model"),
      store: {
        read: () => ({ head: child!.id, nodes: [{ ...root, answers: { retired: "old" } }, child!] }),
        write: () => assert.fail("unreadable scene wrote a change"),
      },
    })
    yield* Effect.forEach(
      ["check", "polish", "record", "passage", "theater"] as const,
      (stage) =>
        Effect.gen(function* () {
          const action = { kind: "runStage" as const, node: child!.id, stage }
          const error = yield* Effect.flip(Stream.runDrain(broken.runStage(action)))
          assert.equal(error._tag, "tavern/Rejected")
          assert.match(error.message, /retired/)
        }),
      { discard: true },
    )
    const error = yield* Effect.flip(
      Stream.runDrain(broken.runStage({ kind: "runStage", node: child!.id, stage: "theater", product: notes.id })),
    )
    assert.equal(error._tag, "tavern/Rejected")
    assert.throws(() => broken.skipStage(child!.id, "passage"), { _tag: "tavern/Rejected" })
  }),
)

it.effect("retrying a failed theater clears obsolete failures in one change without a call", () =>
  Effect.forEach(
    [{ on: false }, { when: { any: [] } }] as const,
    (change) =>
      Effect.gen(function* () {
        let product: Product = { ...notes, role: "theater" }
        let requests = 0
        const model = fake((o) => {
          if (readStage(o).phase === "record") {
            requests++
            throw new Error("invalid token sk-example123")
          }
          return defaultAnswer(readStage(o))
        })
        const s = makeSession({
          card: () => prepareCard({ ...chat, products: [product] }, 0),
          rows: () => ({}),
          model: () => model,
        })
        const t = yield* act(s)
        assert.equal(t.stages?.theater?.code, "internal")
        assert.match(t.stages?.theater?.error ?? "", /sk-\*+/)
        assert.ok(!JSON.stringify(t.stages).includes("example123"))
        product = { ...product, ...change }
        requests = 0
        const events = yield* Stream.runCollect(s.runStage(again(t.id, "theater")))
        assert.equal(requests, 0)
        assert.equal(events.filter((e) => e.kind === "change").length, 1)
        assert.equal(s.log.nodes.get(t.id)?.stages?.theater, undefined)
      }),
    { discard: true },
  ),
)

it.effect("record recovery uses the questions eligible when the prose landed", () =>
  Effect.gen(function* () {
    const shut = { any: [] }
    let products: readonly Product[] = [{ ...notes, when: shut }]
    const query = { id: "weather", text: "Weather?", when: shut, options: [{ id: "sun", text: "Sun", do: [] }] }
    const card = () =>
      prepareCard(
        {
          ...chat,
          products,
          rules: { ...chat.rules, readouts: [query] },
          passages: [{ when: { all: [] }, text: "Later" }],
        },
        0,
      )
    const s = makeSession({ card, rows: () => ({}), model: () => fake((o) => defaultAnswer(readStage(o))) })
    const opening = s.greet({ text: "Opening" }).node!.id
    assert.equal(s.timelineNode(opening).recordTargets, undefined)
    const events = yield* Stream.runCollect(s.act(opening, { text: "Continue" }))
    const narrated = events.find((e) => e.kind === "change")!.node!.id
    const passage = s.log.head!
    assert.notEqual(narrated, passage)
    products = [notes]
    assert.deepEqual(s.timelineNode(narrated).recordTargets, { products: [], readouts: [] })
    assert.equal(s.timelineNode(passage).recordTargets, undefined)
    const landed = yield* Stream.runCollect(s.act(passage, { text: "Go" }))
    assert.deepEqual(landed.find((e) => e.kind === "change")?.node?.turn.recordTargets, {
      products: [notes.id],
      readouts: [],
    })
  }),
)
