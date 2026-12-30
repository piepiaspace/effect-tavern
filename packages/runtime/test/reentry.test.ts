import { committed, laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import { fake } from "@effect-tavern/provider"
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
import { makeSession, outcome, type Store, type Turn } from "../src/session.ts"
import { prepareCard } from "../src/assembly.ts"
import type { Card } from "../src/card.ts"
import { ProductId } from "../src/ids.ts"
import type { Theater } from "../src/theater.ts"
import { prose, textOf } from "../src/journal.ts"
import { historyOf } from "../src/history.ts"
import { turnTranscript } from "../src/projection.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { defaultAnswer, readStage, submit } from "../support/script.ts"
import * as Log from "../src/log.ts"
import { chat } from "./cards/index.ts"

const act = (s: ReturnType<typeof makeSession>) =>
  outcome(s.perform({ kind: "advance", parent: s.log.head, input: { text: "continue" } }))
const again = (node: Turn["id"], stage: "record" | "polish" | "theater") => ({ kind: "runStage" as const, node, stage })
const notes: Theater = { id: ProductId.make("notes"), text: "Notes" }
const harbor = { state: { scene: { place: "harbor" } } }

it.effect(
  "rerunning an earlier record replaces its record alone: every node after it keeps its bytes and folds anew",
  () =>
    Effect.gen(function* () {
      let place = "forest"
      let card: Card = { ...chat, passages: [] }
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
        if (d.phase === "record") return submit(d, place ? { state: { scene: { place } } } : {})
        return defaultAnswer(d)
      })
      const create = () => makeSession({ card, rows: () => ({}), model: () => model, store })
      const s = create()
      yield* act(s)
      const target = yield* act(s)
      place = ""
      const child = yield* act(s)
      const leaf = yield* act(s)
      committed(s.perform({ kind: "checkout", node: target.id }))
      place = "harbor"
      card = { ...card, passages: [{ when: { all: [] }, text: "Tomorrow" }] }
      const reloaded = create()
      const stored = (id: Turn["id"]) => JSON.stringify(reloaded.log.nodes.get(id))
      const [beforeTarget, beforeChild, beforeLeaf] = [stored(target.id), stored(child.id), stored(leaf.id)]
      writes.length = 0
      const events = yield* Stream.runCollect(reloaded.perform(again(target.id, "record")))
      const amended = events.find((e) => e.kind === "change")
      assert.deepEqual(amended?.invalidated, [child.id, leaf.id])
      assert.equal(reloaded.log.nodes.size, 4)
      const after = reloaded.log.nodes.get(target.id)!
      assert.deepEqual(after.record?.patches, [{ op: "replace", path: "/scene/place", value: "harbor" }])
      const { record: _was, stageRevision: _r0, ...restBefore } = JSON.parse(beforeTarget) as Turn
      const { record: _now, stageRevision: _r1, ...restAfter } = JSON.parse(JSON.stringify(after)) as Turn
      assert.deepEqual(restAfter, restBefore)
      // the nodes after it: not one byte rewritten, their state folded anew over the new record
      assert.deepEqual([stored(child.id), stored(leaf.id)], [beforeChild, beforeLeaf])
      assert.deepEqual((reloaded.context(leaf.id).state as { scene: unknown }).scene, { place: "harbor", present: [] })
      // one write, of the target alone; the passage that now opens on the leaf is not run by it
      assert.deepEqual(
        writes.map((c) => [c.node?.id, c.nodes?.length]),
        [[target.id, undefined]],
      )
      assert.equal(reloaded.log.nodes.size, 4)
    }),
)

it.effect("failed and stopped reruns keep the committed journal byte-for-byte and file their calls", () =>
  Effect.gen(function* () {
    const stop = makeSignal()
    let mode: "normal" | "fail" | "stop" = "normal"
    const filed: { node: Turn["id"]; phase: string }[] = []
    const model = fake((o) => defaultAnswer(readStage(o), { notes: "memo" }))
    const s = makeSession({
      card: { ...chat, theaters: [notes] },
      rows: () => ({}),
      execution: () => ({ record: "agent" }),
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
        const result = yield* Effect.result(Stream.runDrain(s.perform(again(t.id, "record"), stop.signal)))
        assert.equal(result._tag, cut === "fail" ? "Failure" : "Success")
        assert.equal(JSON.stringify(s.log.nodes.get(t.id)), before)
        assert.deepEqual(filed, [{ node: t.id, phase: "record" }])
      }),
    )
  }),
)

it.effect(
  "polish keeps both takes: repolish reads the narrator's, and either is a switch away, for the turns after too",
  () =>
    Effect.gen(function* () {
      const text = "他缓缓转身。她微微点头。".repeat(50)
      let pattern = "缓缓"
      const card = () => prepareCard({ ...chat, lexicon: [{ id: "rule", pattern }] }, 0)
      const model = fake((o) => {
        const d = readStage(o)
        if (d.phase === "narrate") return { text }
        if (d.phase === "polish")
          return { text: JSON.stringify(Object.fromEntries(d.targets.map(([id]) => [id, "灯亮了。"]))) }
        return defaultAnswer(d)
      })
      const s = makeSession({ card, rows: () => ({}), model: () => model })
      const t = yield* act(s)
      assert.deepEqual([textOf(t.reply), s.timelineNode(t.id).take], [text, "polished"])
      pattern = "微微"
      const next = yield* outcome(s.perform(again(t.id, "polish")))
      assert.notEqual(prose(next), prose(t))
      const after = prose(next)
      assert.deepEqual(s.detail(t.id).takes, { original: text, polished: after })
      const reads = () => {
        const cur = s.log.nodes.get(t.id)!
        const node = s.timelineNode(t.id)
        const [unit] = turnTranscript(cur)
        return [node.take, node.prose, historyOf(cur).prose, unit.kind === "exchange" && textOf(unit.assistant)]
      }
      const show = (shown: boolean) => Stream.runDrain(s.perform({ kind: "showPolished", node: t.id, shown }))
      yield* show(false)
      assert.deepEqual(reads(), ["original", text, text, text])
      yield* show(true)
      assert.deepEqual(reads(), ["polished", after, after, after])
      // today's lexicon finds nothing: the narrator's prose shows, the take before it stays to go back to
      pattern = "没有这个词"
      yield* Stream.runDrain(s.perform(again(t.id, "polish")))
      assert.deepEqual(reads(), ["original", text, text, text])
      yield* show(true)
      assert.deepEqual(reads(), ["polished", after, after, after])
      // a revised line keeps the prose as it reads
      const kept = yield* outcome(s.perform({ kind: "edit", node: t.id, input: { text: "换句话" } }))
      assert.deepEqual([prose(kept), kept.polished], [after, undefined])
      const refused = yield* Effect.result(
        Stream.runDrain(s.perform({ kind: "showPolished", node: kept.id, shown: true })),
      )
      assert.equal(refused._tag, "Failure")
    }),
)

it.effect("a passage's own record can close and reopen the leaf while preserving its opening", () =>
  Effect.gen(function* () {
    const card: Card = {
      ...chat,
      heading: undefined,
      fiction: [],
      state: {
        schema: { type: "object", properties: { clock: { type: "integer" } }, required: ["clock"] },
        initial: { clock: 0 },
      },
      over: { path: "clock", op: "gte", value: 2 },
      passages: [
        { when: { path: "clock", is: 0 }, text: "Dawn", patches: [{ op: "replace", path: "/clock", value: 1 }] },
      ],
    }
    let draft = {}
    const model = fake((o) => {
      const d = readStage(o)
      return d.phase === "record" ? submit(d, draft) : defaultAnswer(d)
    })
    const s = makeSession({ card, rows: () => ({}), model: () => model })
    const t = yield* act(s)
    assert.ok(t.passage)
    assert.equal((s.context(t.id).state as { clock: number }).clock, 1)
    draft = { state: { clock: 2 } }
    const next = yield* outcome(s.perform(again(t.id, "record")))
    assert.equal(next.over, "rule")
    yield* Stream.runDrain(s.perform({ kind: "skipStage", node: t.id, stage: "record" }))
    assert.deepEqual(
      [s.timelineNode(t.id).over, (s.context(t.id).state as { clock: number }).clock, s.log.nodes.size],
      [undefined, 1, 2],
    )
  }),
)

it.effect("automatic theaters with a committed result buffer newly enabled products until they all succeed", () =>
  Effect.gen(function* () {
    const product = (id: string): Theater => ({ id: ProductId.make(id), text: id })
    let products = [product("first")]
    let attempts = 0
    const model = fake((o) => defaultAnswer(readStage(o), { first: "one", second: "two", third: "three" }))
    const s = makeSession({
      card: () => prepareCard({ ...chat, theaters: products }, 0),
      rows: () => ({}),
      model: (phase, _, task) => {
        if (phase === "record" && task === "product" && ++attempts === 2) throw new NoModel()
        return model
      },
    })
    const t = yield* act(s)
    assert.equal(t.stages?.theater?.status, "committed")
    products = [...products, product("second"), product("third")]
    const err = yield* Effect.flip(Stream.runDrain(s.perform(again(t.id, "theater"))))
    assert.ok(err instanceof NoModel)
    assert.equal(JSON.stringify(s.log.nodes.get(t.id)), JSON.stringify(t))
    const node = yield* outcome(s.perform(again(t.id, "theater")))
    assert.deepEqual(node.theaters, { first: "one", second: "two", third: "three" })
    products = [...products, { ...product("closed"), inputPhase: "postState", when: { any: [] } }]
    const events = yield* Stream.runCollect(s.perform(again(t.id, "theater")))
    assert.ok(events.every((e) => e.kind !== "change"))
  }),
)

it.effect("a rule ending can be taken back to the exact interrupted prose end after reopening the story", () =>
  Effect.forEach(
    ["stopped", "truncated"] as const,
    (proseStatus) =>
      Effect.gen(function* () {
        const card: Card = { ...chat, over: { path: "scene.place", is: "harbor" } }
        const model = fake((o) => defaultAnswer(readStage(o), harbor))
        const opening = laid(makeSession({ card, model: () => model, rows: () => ({}) }), { text: "draft" }).node!.turn
        const partial: Turn = {
          ...opening,
          input: { text: "continue" },
          proseStatus,
          ...(proseStatus === "truncated" && { stages: { narrate: { status: "failed" as const, error: "cut" } } }),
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
        const recorded = yield* outcome(load().perform(again(partial.id, "record")))
        assert.deepEqual([recorded.over, recorded.proseStatus], ["rule", proseStatus])
        yield* Stream.runDrain(load().perform({ kind: "skipStage", node: partial.id, stage: "record" }))
        assert.deepEqual([saved.nodes[0].over, saved.nodes[0].proseStatus], [undefined, proseStatus])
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
      card: { ...chat, theaters: [{ id, text: "aside" }] },
      rows: () => ({}),
      model: () => model,
      store: { read: () => undefined, write: (c) => writes.push(c) },
    })
    const node = yield* act(s)
    assert.deepEqual(node.stages?.theater?.failedProducts, [id])
    fail = false
    writes.length = 0
    const events = yield* Stream.runCollect(
      s.perform({ kind: "runStage", stage: "theater", node: node.id, product: id }),
    )
    assert.equal(events.filter((e) => e.kind === "change").length, 1)
    assert.equal(writes.length, 1)
    assert.deepEqual(
      [writes[0].node?.theaters[id], writes[0].node?.stages?.theater],
      ["a word", { status: "committed" }],
    )
  }),
)

it.effect(
  "an edit records again the prose of a turn made without a line; a static opening's edit keeps its effects and calls nothing",
  () =>
    Effect.gen(function* () {
      const records: string[] = []
      const model = fake((o) => {
        const stage = readStage(o)
        if (stage.phase === "record") records.push(stage.phase)
        return defaultAnswer(stage, harbor)
      })
      const s = makeSession({ card: chat, rows: () => ({}), model: () => model })
      const opening = laid(s, { text: "Opening" }).node!.id
      const told = yield* outcome(s.perform({ kind: "advance", prose: "They walk on." }))
      const recorded = records.length
      assert.deepEqual([told.frozenPlan?.record, recorded, told.input.text], ["agent", 1, ""])
      const edited = yield* outcome(s.perform({ kind: "edit", node: told.id, text: "They stay." }))
      assert.deepEqual([records.length, prose(edited), edited.sibling], [recorded + 1, "They stay.", "edit"])
      assert.deepEqual(edited.record?.patches, [{ op: "replace", path: "/scene/place", value: "harbor" }])
      assert.deepEqual([s.timelineNode(told.id).plan?.record, s.timelineNode(opening).plan], ["agent", undefined])
      const greeting = yield* outcome(s.perform({ kind: "edit", node: opening, text: "New opening" }))
      assert.deepEqual(
        [records.length, prose(greeting), greeting.record, greeting.parent],
        [recorded + 1, "New opening", undefined, null],
      )
    }),
)

it.effect("edit and reword land before their own record can end the story", () =>
  Effect.gen(function* () {
    const card: Card = { ...chat, over: { path: "scene.place", is: "harbor" } }
    let fail = false
    const model = fake((o) => defaultAnswer(readStage(o), harbor))
    const s = makeSession({
      card,
      rows: () => ({}),
      model: (phase) => {
        if (phase === "record" && fail) throw new NoModel()
        return model
      },
    })
    const opening = laid(s, { text: "Opening" }).node!.id
    const closed = yield* outcome(s.perform(again(opening, "record")))
    assert.deepEqual([closed.over, closed.proseStatus], ["rule", "supplied"])
    const edited = yield* outcome(s.perform({ kind: "edit", node: opening, text: "New opening" }))
    assert.deepEqual(
      [edited.proseStatus, edited.over, edited.record, edited.theaters],
      ["supplied", undefined, undefined, {}],
    )
    const base = yield* act(s)
    assert.equal(base.over, "rule")
    fail = true
    yield* Effect.forEach(
      [s.perform({ kind: "reword", node: base.id }), s.perform({ kind: "edit", node: base.id, text: "Different" })],
      (stream) =>
        Effect.gen(function* () {
          const events = yield* Stream.runCollect(stream)
          const landed = events.find((e) => e.kind === "change")?.node?.turn
          assert.deepEqual([landed?.over, landed?.record], [undefined, undefined])
          const sibling = s.log.nodes.get(s.log.head!)!
          assert.deepEqual([sibling.over, sibling.stages?.record?.code], [undefined, "no-model"])
          yield* act(s)
        }),
      { discard: true },
    )
  }),
)

it.effect("an ancestor the card can no longer read rejects every stage re-entry without a write or model call", () =>
  Effect.gen(function* () {
    // the shape admits a word for `bond` as well as a number, and the story wrote one: its lock cannot compare it to 8
    const shape = chat.state!.schema as { properties: Record<string, object> }
    const card: Card = {
      ...chat,
      state: {
        ...chat.state!,
        schema: {
          ...shape,
          properties: { ...shape.properties, bond: { anyOf: [{ type: "integer" }, { type: "string" }] } },
        },
      },
      passages: [{ when: { all: [] }, text: "Later" }],
      theaters: [notes],
      lore: [
        {
          id: "li",
          layers: ["one", "two"],
          unlock: [{ all: [] }, { path: "bond", op: "gte", value: 8 }],
          offer: { any: [] },
        },
      ],
    }
    const original = makeSession({ card, rows: () => ({}), model: () => fake(() => ({ text: "line" })) })
    const root = laid(original, { text: "opening" }).node!.turn
    const { node: child } = Log.add(original.log, { ...root, parent: root.id, input: { text: "continue" } })[1]
    const broken = makeSession({
      card,
      rows: () => ({}),
      model: () => assert.fail("unreadable scene called a model"),
      store: {
        read: () => ({
          head: child!.id,
          nodes: [
            { ...root, record: { patches: [{ op: "replace", path: "/bond", value: "close" }], events: [] } },
            child!,
          ],
        }),
        write: () => assert.fail("unreadable scene wrote a change"),
      },
    })
    yield* Effect.forEach(
      ["polish", "record", "passage", "theater"] as const,
      (stage) =>
        Effect.gen(function* () {
          const action = { kind: "runStage" as const, node: child!.id, stage }
          const error = yield* Effect.flip(Stream.runDrain(broken.perform(action)))
          assert.equal(error._tag, "tavern/Rejected")
          assert.match(error.message, /cannot be read.*bond is not a number/)
        }),
      { discard: true },
    )
    const error = yield* Effect.flip(
      Stream.runDrain(broken.perform({ kind: "runStage", node: child!.id, stage: "theater", product: notes.id })),
    )
    assert.equal(error._tag, "tavern/Rejected")
    const skipped = yield* Effect.flip(
      Stream.runDrain(broken.perform({ kind: "skipStage", node: child!.id, stage: "passage" })),
    )
    assert.equal(skipped._tag, "tavern/Rejected")
  }),
)

it.effect("retrying a failed theater clears obsolete failures in one change without a call", () =>
  Effect.forEach(
    [{ on: false }, { inputPhase: "postState", when: { any: [] } }] as const,
    (change) =>
      Effect.gen(function* () {
        let product: Theater = notes
        let requests = 0
        const model = fake((o) => {
          if (readStage(o).phase === "record") {
            requests++
            throw new Error("invalid token sk-example123")
          }
          return defaultAnswer(readStage(o))
        })
        const s = makeSession({
          card: () => prepareCard({ ...chat, theaters: [product] }, 0),
          rows: () => ({}),
          model: () => model,
        })
        const t = yield* act(s)
        assert.equal(t.stages?.theater?.code, "internal")
        assert.match(t.stages?.theater?.error ?? "", /sk-\*+/)
        assert.ok(!JSON.stringify(t.stages).includes("example123"))
        product = { ...product, ...change }
        requests = 0
        const events = yield* Stream.runCollect(s.perform(again(t.id, "theater")))
        assert.equal(requests, 0)
        assert.equal(events.filter((e) => e.kind === "change").length, 1)
        assert.equal(s.log.nodes.get(t.id)?.stages?.theater, undefined)
      }),
    { discard: true },
  ),
)
