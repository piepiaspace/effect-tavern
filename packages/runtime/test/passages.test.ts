import { test } from "vite-plus/test"
import { NodeId, ProductId, ResourceId } from "../src/ids.ts"
import assert from "node:assert/strict"
import { Effect, Fiber, Stream } from "effect"
import { fake, fakeDecision } from "@effect-tavern/provider"
import { makeSession, outcome } from "../src/session.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { decodeCard, type Card } from "../src/card.ts"
import { assemble, prepareCard } from "../src/assembly.ts"
import { makeDerived } from "../src/derived.ts"
import { narratorHistory } from "../src/history.ts"
import { lint } from "../src/lint.ts"
import { chat, productsOff } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
const card: Card = {
  ...chat,
  products: [...(chat.products ?? []), { ...productsOff.pack!.products!.find((p) => p.id === "notes")!, on: true }],
  fiction: [],
  greetings: [{ text: "old dawn" }],
  rules: {
    fields: [{ path: "clock", type: "int", initial: 0 }],
    readouts: [{ id: "time", text: "time?", options: [{ id: "tick", text: "tick", do: [{ path: "clock", add: 1 }] }] }],
  },
  passages: [
    {
      when: { path: "fields.clock", op: "gte", value: 1 },
      text: "new dawn",
      digest: [],
      do: [{ path: "clock", set: 0 }],
    },
  ],
}
const create = (c = card) =>
  makeSession({
    card: c,
    rows: () => productsOff,
    model: () => fake((o) => defaultAnswer(readStage(o), { notes: "day note" })),
  })
const S = create()
test("A passage can fire after plain narration even when no record call is due", async () => {
  const T = create({
    ...card,
    products: [],
    rules: { fields: [] },
    passages: [{ when: { all: [] }, text: "Ending", end: true }],
  })
  const ending = await Effect.runPromise(outcome(T.act(null, { text: "end" })))
  assert.equal(ending.end, "over")
  assert.equal(ending.passage, true)
  assert.equal(T.log.nodes.get(ending.parent!)!.stages?.passage?.status, "committed")
})

test("a passage's text with a hole nothing fills commits with the literal (#170: names.ts)", async () => {
  const root = S.greet(card.greetings[0])
  const p = await Effect.runPromise(outcome(S.act(root.head, { text: "old day" })))
  assert.equal(p.passage, true)
  assert.equal(p.boundary, true)
  assert.equal(S.context(p.id).fields.clock, 0)
  const path = [...S.log.nodes.values()]
  assert.equal(path.length, 3)
  assert.equal(p.parent, path[1].id)
  const A = assemble(prepareCard({ ...card, lore: [] }, 0), productsOff)
  const D = makeDerived(
    () => A,
    () => ({ budget: 0, keep: 2, block: 2 }),
  )
  assert.equal(D.at(path).summary(), undefined)
  assert.equal(D.at(path).known().known, "Known: ")
  assert.deepEqual(
    narratorHistory(path).map((m) => m.text),
    ["new dawn"],
  )
  assert.ok(!JSON.stringify(D.at(path).ledger()).includes("old day"))
  const E = create({ ...card, passages: [{ when: { all: [] }, text: "ending", end: true }, ...card.passages!] })
  const e0 = E.greet(card.greetings[0])
  const e = await Effect.runPromise(outcome(E.act(e0.head, { text: "end" })))
  assert.equal(e.end, "over")
  await assert.rejects(Effect.runPromise(outcome(E.act(e.id, { text: "again" }))), /terminal node/)
  await Effect.runPromise(outcome(E.swipe(e.parent!)))
  // a passage's text with a hole nothing fills commits with the literal (#170: names.ts)
  const U = create({ ...card, passages: [{ when: { all: [] }, text: "ending {{user}}", end: true }] })
  const u = await Effect.runPromise(outcome(U.act(U.greet(card.greetings[0]).head, { text: "end" })))
  assert.deepEqual(u.reply, [{ type: "text", text: "ending {{user}}" }])
  const O = create({
    ...card,
    passages: undefined,
    rules: { ...card.rules, over: { path: "fields.clock", op: "gte", value: 1 } },
  })
  const o0 = O.greet(card.greetings[0])
  assert.equal((await Effect.runPromise(outcome(O.act(o0.head, { text: "end" })))).end, "over")
  const N = create({ ...card, passages: [{ when: { all: [] }, note: "new dawn", digest: [], end: true }] })
  const n0 = N.greet(card.greetings[0])
  const n = await Effect.runPromise(outcome(N.act(n0.head, { text: "day" })))
  assert.equal(n.end, "over")
  assert.equal(n.boundary, true)
  assert.equal(N.log.nodes.size, 3)
  assert.equal(decodeCard(card).passages?.length, 1)
  assert.ok(
    lint({ ...card, passages: [{ when: { all: [] }, text: "x", digest: ["missing"] }] }).some(
      (d) => d.rule === "unknown-product",
    ),
  )
  const dc: Card = {
    ...card,
    products: [
      {
        id: ProductId.make("memory"),
        role: "chronicle",
        text: "Remember this day",
        shape: { kind: "text" },
        on: true,
        feed: true,
        when: { any: [] },
      },
    ],
    passages: [{ ...card.passages![0], digest: ["memory"] }],
  }
  // A free narrator remembers the author's plan. Both settlement paths see only the scenes it wrote.
  {
    const plan = "下一幕让县令辞官，这幕先写送信"
    const prose = "信使把信递给了门房。"
    const scenes = { narrate: [] as string[], record: [] as string[], digest: [] as string[] }
    const s = makeSession({
      rows: () => ({}),
      card: {
        ...dc,
        hasPlayerCharacter: false,
        products: [
          ...dc.products!,
          {
            id: ProductId.make("notes"),
            role: "chronicle",
            text: "Record this scene",
            shape: { kind: "text" },
            feed: true,
            on: true,
          },
        ],
        passages: [{ ...dc.passages![0], when: { path: "fields.clock", is: 3 } }],
      },
      policy: { budget: 0, keep: 2, block: 1 },
      model: () =>
        fake((o) => {
          const doc = readStage(o)
          if (doc.phase === "narrate") {
            scenes.narrate.push(JSON.stringify(o.prompt))
            return { text: prose }
          }
          if (doc.phase === "record")
            scenes[doc.asked.includes("memory") ? "digest" : "record"].push(JSON.stringify(o.prompt))
          return defaultAnswer(doc, { notes: "收到了来信", memory: prose })
        }),
    })
    const first = await Effect.runPromise(outcome(s.act(null, { text: plan })))
    const second = await Effect.runPromise(outcome(s.act(first.id, { text: "继续送信" })))
    const third = await Effect.runPromise(outcome(s.act(second.id, { text: "把信交给县令" })))
    assert.equal(third.passage, true)
    assert.ok(scenes.narrate[1].includes(plan))
    assert.deepEqual([scenes.record.length, scenes.digest.length], [3, 1])
    const digest = JSON.parse(scenes.digest[0]) as { role: string; content: unknown }[]
    const fold = digest.findIndex((m) => JSON.stringify(m.content).includes("<story_summary>"))
    assert.ok(fold >= 0 && JSON.stringify(digest[fold].content).includes("收到了来信"))
    assert.deepEqual(
      digest.slice(fold + 1).map((m) => m.role),
      ["user", "assistant", "user", "assistant", "user"],
    )
    assert.doesNotMatch(scenes.digest[0], /继续送信|把信交给县令/)
    for (const request of [...scenes.record, ...scenes.digest]) {
      assert.ok(request.includes(prose))
      assert.ok(!request.includes("辞官") && !request.includes("Player's line:"))
    }
  }
  const R = makeSession({
    card: dc,
    rows: () => ({}),
    model: () =>
      fake((o) => {
        const doc = readStage(o)
        if (doc.phase === "record" && doc.asked.includes("memory")) {
          if (failDigest) throw new Error("digest unavailable")
          return defaultAnswer(doc, { memory: "remembered day" })
        }
        if (doc.phase === "record") records++
        return defaultAnswer(doc, { notes: "old day note" })
      }),
  })
  const r0 = R.greet(dc.greetings[0])
  // A failed digest is the passage's outcome on the node; the turn itself stands.
  await Effect.runPromise(outcome(R.act(r0.head, { text: "old day" })))
  const pending = R.log.head!
  assert.equal(R.log.nodes.get(pending)?.stages?.passage?.status, "failed")
  assert.match(R.log.nodes.get(pending)?.stages?.passage?.error ?? "", /digest unavailable/)
  failDigest = false
  const r = await Effect.runPromise(outcome(R.runStage({ kind: "runStage", node: pending, stage: "passage" })))
  assert.equal(records, 1)
  assert.equal(r.products.memory, "remembered day")
  assert.equal(R.log.nodes.size, 3)
  const rdA = assemble(prepareCard({ ...dc, lore: [] }, 0), {})
  const rd = makeDerived(
    () => rdA,
    () => ({ budget: 0, keep: 2, block: 2 }),
  )
  assert.deepEqual(rd.at([...R.log.nodes.values()]).known(), { known: "Known: remembered day", current: undefined })
  const ldA = assemble(prepareCard({ ...card, lore: [entry] }, 0), productsOff)
  const ld = makeDerived(
    () => ldA,
    () => ({ budget: 0, keep: 2, block: 2 }),
  )
  const lp = path.map((t, i) =>
    i === 1
      ? {
          ...t,
          deliveries: (["window", "permanent"] as const).map((residency) => ({
            resourceId: ResourceId.make("card:secret"),
            revision: "1",
            title: residency,
            text: residency,
            source: "card" as const,
            residency,
          })),
        }
      : t,
  )
  assert.deepEqual(
    ld
      .at(lp)
      .resident()
      .map((d) => d.resourceId),
    ["card:secret"],
  )
  assert.equal((ld.at(lp).context().lore as Record<string, { floor: number }>).secret.floor, 1)
  const longer = [
    ...lp,
    ...[3, 4, 5].map((id) => ({
      ...p,
      id: NodeId.make(id),
      parent: NodeId.make(id - 1),
      boundary: undefined,
      products: { notes: "new epoch" },
    })),
  ]
  assert.ok(ld.at(longer).summary()?.text.includes("new epoch"))
  assert.ok(!ld.at(longer).summary()?.text.includes("day note"))
  // A failed passage is the node's outcome; skipping it preserves the committed player record.
  assert.equal(R.timelineNode(pending).stages?.record?.status, "committed")
  failDigest = true
  await Effect.runPromise(outcome(R.act(r.id, { text: "another day" })))
  const failedPassage = R.log.head!
  assert.equal(R.timelineNode(failedPassage).stages?.passage?.status, "failed")
  assert.equal(R.log.nodes.get(failedPassage)!.stages?.record?.status, "committed")
  const beforeSkip = R.context(failedPassage).fields.clock
  R.skipStage(failedPassage, "passage")
  assert.equal(R.timelineNode(failedPassage).stages?.passage?.status, "skipped")
  assert.equal(R.timelineNode(failedPassage).stages?.passage?.error, undefined)
  assert.equal(R.context(failedPassage).fields.clock, beforeSkip)
  failDigest = false
  await Effect.runPromise(outcome(R.act(failedPassage, { text: "continue after skip" })))
  const dynamicCard: Card = {
    ...dc,
    director: true,
    products: [
      ...dc.products!,
      {
        id: ProductId.make("scene"),
        role: "world",
        text: "Scene",
        on: true,
        feed: true,
        shape: { kind: "record", keys: [{ key: "place", type: "text" }] },
        initial: { place: "old-world-place" },
        when: { any: [] },
      },
    ],
    rules: { ...dc.rules, fields: [{ path: "clock", type: "int", initial: 1 }] },
    lore: [
      {
        id: "morning",
        layers: ["morning baseline", "fresh morning"],
        unlock: { all: [] },
        offer: { path: "fields.clock", is: 0 },
      },
      ...(["window", "permanent"] as const).map((residency) => ({
        id: residency,
        layers: [`${residency} baseline`, `${residency} evidence`],
        residency,
        unlock: { all: [] },
        offer: { path: "fields.clock", is: 1 },
      })),
    ],
    passages: [
      {
        when: { path: "fields.clock", op: "gte", value: 2 },
        note: "new morning",
        digest: ["memory", "scene"],
        do: [{ path: "clock", set: 0 }],
      },
    ],
  }
  const lookupDecisions: string[] = []
  const V = makeSession({
    card: dynamicCard,
    rows: () => ({}),
    decision: () =>
      fakeDecision(({ state, questions }) => {
        if (questions.u0) {
          assert.ok(typeof state === "string")
          lookupDecisions.push(state)
        }
        return {} // leave the ordinary lookup and readout paths active as well
      }),
    model: () =>
      fake((o) => {
        const doc = readStage(o)
        if (doc.phase === "record" && doc.asked.includes("memory")) {
          digested = true
          const answer = defaultAnswer(doc, { memory: "digest evidence" })
          return {
            ...answer,
            toolCalls: [{ name: "patch_scene", input: { patch: { place: "new-world-place" } } }, ...answer.toolCalls!],
          }
        }
        if (digested) {
          openingPrompts.push({ phase: doc.phase, text: JSON.stringify(o.prompt) })
          if (failOpening && doc.phase === "narrate") throw new Error("opening unavailable")
        }
        if (doc.phase === "narrate") return { text: digested ? "new prose" : "old prose evidence" }
        return defaultAnswer(doc, { notes: digested ? "new note" : "old note evidence" })
      }),
  })
  const v0 = V.greet(dynamicCard.greetings[0])
  await Effect.runPromise(outcome(V.act(v0.head, { text: "old input evidence" })))
  const failedOpening = V.log.head!
  assert.equal(V.timelineNode(failedOpening).stages?.passage?.status, "failed")
  assert.equal(V.log.nodes.size, 2)
  failOpening = false
  const v = await Effect.runPromise(outcome(V.runStage({ kind: "runStage", node: failedOpening, stage: "passage" })))
  assert.equal(v.passage, true)
  assert.equal(V.timelineNode(failedOpening).stages?.passage?.status, "committed")
  assert.equal(V.log.nodes.size, 3)
  assert.deepEqual(V.context(v.id).world.scene, { place: "new-world-place" })
  for (const { phase, text } of openingPrompts) {
    assert.ok(!text.includes("old prose evidence"), phase)
    assert.ok(!text.includes("old input evidence"), phase)
    assert.ok(!text.includes("old note evidence"), phase)
    if (["lookup", "narrate", "record"].includes(phase)) assert.ok(text.includes("new-world-place"), phase)
    assert.ok(!text.includes("window evidence"), phase)
    if (["lookup", "narrate", "record"].includes(phase)) assert.ok(text.includes("digest evidence"), phase)
  }
  assert.ok(openingPrompts.some((p) => p.phase === "lookup"))
  assert.match(lookupDecisions[0], /old dawn/)
  const afterDigest = lookupDecisions.filter((state) => state.includes("new morning"))
  assert.ok(afterDigest.length > 0)
  for (const state of afterDigest) assert.doesNotMatch(state, /old prose evidence/)
  assert.ok(openingPrompts.some((p) => p.phase === "direct"))
  assert.ok(openingPrompts.some((p) => p.phase === "narrate" && p.text.includes("permanent evidence")))
  // Skipping an in-flight digest through the run's signal cuts it; the run writes skipped and nothing else.
  let entered!: () => void
  let release!: () => void
  const ready = new Promise<void>((r) => {
    entered = r
  })
  const wait = new Promise<void>((r) => {
    release = r
  })
  const fast = fake((o) => defaultAnswer(readStage(o), { notes: "day", memory: "late digest" }))
  const original = fast.model as any
  const slow = {
    ...fast,
    model: Object.assign(Object.create(original), {
      doGenerate: async (o: any) => {
        if (readStage(o).asked.includes("memory")) {
          entered()
          await wait
        }
        return original.doGenerate(o)
      },
    }),
  }
  const Q = makeSession({ card: dc, rows: () => ({}), model: () => slow })
  const q0 = Q.greet(dc.greetings[0])
  const qs = makeSignal()
  const fiber = Effect.runFork(Stream.runCollect(Q.act(q0.head, { text: "day" }, qs.signal)))
  await ready
  const q = Q.log.head!
  assert.equal(Q.timelineNode(q).stages?.passage, undefined)
  qs.send({ kind: "skip", node: q, stage: "passage" })
  release()
  await Effect.runPromise(Fiber.await(fiber))
  assert.equal(Q.timelineNode(q).stages?.passage?.status, "skipped")
  assert.equal(Q.timelineNode(q).stages?.record?.status, "committed")
  assert.equal(Q.log.nodes.size, 2)
  const C = makeSession({
    card: dynamicCard,
    rows: () => ({}),
    model: () =>
      fake((o) => {
        const doc = readStage(o)
        if (doc.phase === "record" && doc.asked.includes("memory")) {
          inOpening = true
          return defaultAnswer(doc, { memory: "digest evidence" })
        }
        if (inOpening && doc.phase === "record") throw new Error("opening record unavailable")
        return defaultAnswer(doc, { notes: "day" })
      }),
  })
  const c0 = C.greet(dynamicCard.greetings[0])
  await Effect.runPromise(outcome(C.act(c0.head, { text: "day" })))
  const child = C.log.nodes.get(C.log.head!)!
  assert.equal(child.passage, true)
  assert.equal(C.timelineNode(child.id).stages?.record?.status, "failed")
  assert.equal(C.timelineNode(child.parent!).stages?.record?.status, "committed")
  C.skipStage(child.id, "record")
  inOpening = false
  await Effect.runPromise(outcome(C.act(child.id, { text: "continue" })))
  // A passage's own settlement must never leak into its on-demand reconstruction of the digest or catalog.
  {
    const prompts: unknown[] = []
    const order: string[] = []
    const T = makeSession({
      card: {
        ...card,
        products: [
          ...card.products!,
          {
            id: ProductId.make("track"),
            role: "theater",
            on: true,
            text: "Choose a track.",
            shape: { kind: "table", columns: [{ key: "id", type: "enum", catalog: "tracks" }] },
          },
        ],
        catalogs: [{ id: "tracks", items: [{ id: "pre" }, { id: "post", when: { path: "clock", is: 1 } }] }],
        passages: [
          { when: { path: "clock", is: 1 }, note: "new day", digest: ["notes"], do: [{ path: "clock", set: 0 }] },
        ],
      },
      rows: () => productsOff,
      model: () =>
        fake((o) => {
          const d = readStage(o)
          if (d.asked.includes("track")) {
            prompts.push([o.prompt, o.responseFormat])
            order.push("track")
          }
          const digest = d.subject.includes("preceding story transcript")
          if (digest) order.push("digest")
          return defaultAnswer(d, { notes: digest ? "interval digest" : "scene note", track: [{ id: "pre" }] })
        }),
    })
    const child = await Effect.runPromise(outcome(T.act(null, { text: "day" })))
    assert.deepEqual(order, ["track", "digest", "track"])
    assert.equal(child.passage, true)
    for (const [i, id] of [child.parent!, child.id].entries()) {
      await Effect.runPromise(
        outcome(T.runStage({ kind: "runStage", node: id, stage: "theater", product: ProductId.make("track") })),
      )
      assert.deepEqual(prompts.at(-1), prompts[i])
      assert.ok(!JSON.stringify(prompts[i]).includes('"post"'))
    }
  }
})

// Explicit digest bypasses the ordinary gate, and a failed digest resumes without rerunning the player's record.
let failDigest = true

let records = 0

// A hard boundary retires window deliveries, but permanent context and unlock floors survive reset.
const entry = {
  id: "secret",
  layers: ["secret"],
  unlock: { path: "fields.clock", op: "gte", value: 1 },
  offer: { any: [] },
} as const

// A dynamic passage sees the new epoch and digest from lookup through record, before its node exists.
let digested = false

let failOpening = true

const openingPrompts: { phase: string; text: string }[] = []

// After a dynamic node lands, a record failure belongs to that node; skipping it must leave no blocked ancestor.
let inOpening = false

test("a filtered dynamic ending lands its fragment without checking or polishing it", async () => {
  let streams = 0
  const model = fake((o) => {
    const d = readStage(o)
    if (d.phase === "narrate" && ++streams === 2) return { text: "partial ending", finishReason: "content-filter" }
    return defaultAnswer(d)
  })
  const session = makeSession({
    card: { ...chat, guard: ["Check."], products: [], passages: [{ when: { all: [] }, note: "End it", end: true }] },
    rows: () => ({}),
    model: () => model,
  })
  const child = await Effect.runPromise(outcome(session.act(null, { text: "begin" })))
  assert.deepEqual(
    [child.passage, child.end, child.stages?.narrate?.status, child.stages?.record],
    [true, "truncated", "failed", undefined],
  )
})
