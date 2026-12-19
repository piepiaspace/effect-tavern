import { laid } from "../support/perform.ts"
import { test } from "vite-plus/test"
import { NodeId, ProductId, ResourceId } from "../src/ids.ts"
import assert from "node:assert/strict"
import { Effect, Fiber, Stream } from "effect"
import { fake, fakeDecision, type FakeCall } from "@effect-tavern/provider"
import { makeSession, outcome } from "../src/session.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { decodeCard, type Card } from "../src/card.ts"
import { assemble, prepareCard } from "../src/assembly.ts"
import { makeDerived } from "../src/derived.ts"
import { narratorMessages, projectModelTranscript, resolveDeterministicWindow } from "../src/projection.ts"
import { chat, theatersOff } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const clock = (value: number) => ({ op: "replace" as const, path: "/clock", value })
const { heading: _heading, ...chatNoHeading } = chat
const card: Card = {
  ...chatNoHeading,
  fiction: [],
  greetings: [{ text: "old dawn" }],
  state: {
    schema: {
      type: "object",
      properties: {
        clock: { type: "integer", minimum: 0 },
        scene: { type: "object", properties: { place: { type: "string" } }, required: ["place"] },
      },
      required: ["clock", "scene"],
    },
    initial: { clock: 0, scene: { place: "old-world-place" } },
  },
  passages: [{ when: { path: "clock", op: "gte", value: 1 }, text: "new dawn", boundary: true, patches: [clock(0)] }],
}
const tick = { state: { clock: 1 }, events: ["day note"] }
const create = (c = card) =>
  makeSession({
    card: c,
    rows: () => theatersOff,
    model: () => fake((o) => defaultAnswer(readStage(o), tick)),
  })
const clockOf = (s: ReturnType<typeof create>, id: NodeId) => (s.context(id).state as { clock: number }).clock
const said = (o: FakeCall) => JSON.stringify(o.prompt)
const S = create()
test("A passage can fire after plain narration even when no record call is due", async () => {
  const T = create({ ...card, state: undefined, passages: [{ when: { all: [] }, text: "Ending", end: true }] })
  const ending = await Effect.runPromise(outcome(T.perform({ kind: "advance", parent: null, input: { text: "end" } })))
  assert.equal(ending.over, "passage")
  assert.equal(ending.passage, true)
  assert.equal(T.log.nodes.get(ending.parent!)!.stages?.passage?.status, "committed")
  assert.equal(T.log.nodes.get(ending.parent!)!.stages?.record, undefined)
})

test("a passage opens a new window over the state it carries on", async () => {
  const root = laid(S, card.greetings[0])
  const p = await Effect.runPromise(
    outcome(S.perform({ kind: "advance", parent: root.head, input: { text: "old day" } })),
  )
  assert.equal(p.passage, true)
  assert.equal(p.boundary, true)
  assert.deepEqual(p.pre, { patches: [clock(0)], events: [] })
  assert.equal(clockOf(S, p.id), 0)
  assert.equal(clockOf(S, p.parent!), 1)
  const path = [...S.log.nodes.values()]
  assert.equal(path.length, 3)
  assert.equal(p.parent, path[1].id)
  const A = assemble(prepareCard({ ...card, lore: [] }, 0), theatersOff)
  const D = makeDerived(
    () => A,
    () => ({ ceiling: 0, prewarm: 0, keep: 2, stride: 1 }),
  )
  assert.equal(D.at(path).summary(), undefined)
  assert.deepEqual(
    narratorMessages(
      resolveDeterministicWindow(projectModelTranscript(path), new Map(), 0, {
        ceiling: Infinity,
        prewarm: Infinity,
        keep: 4,
        stride: 1,
      }),
    ).map((m) => m.text),
    ["new dawn"],
  )
  const E = create({ ...card, passages: [{ when: { all: [] }, text: "ending", end: true }, ...card.passages!] })
  const e0 = laid(E, card.greetings[0])
  const e = await Effect.runPromise(outcome(E.perform({ kind: "advance", parent: e0.head, input: { text: "end" } })))
  assert.equal(e.over, "passage")
  await assert.rejects(
    Effect.runPromise(outcome(E.perform({ kind: "advance", parent: e.id, input: { text: "again" } }))),
    /terminal node/,
  )
  await Effect.runPromise(outcome(E.perform({ kind: "swipe", node: e.parent! })))
  // a passage's text with a hole nothing fills commits with the literal (#170: names.ts)
  const U = create({ ...card, passages: [{ when: { all: [] }, text: "ending {{user}}", end: true }] })
  const u = await Effect.runPromise(
    outcome(U.perform({ kind: "advance", parent: laid(U, card.greetings[0]).head, input: { text: "end" } })),
  )
  assert.deepEqual(u.reply, [{ type: "text", text: "ending {{user}}" }])
  const O = create({ ...card, passages: undefined, over: { path: "clock", op: "gte", value: 1 } })
  const o0 = laid(O, card.greetings[0])
  assert.equal(
    (await Effect.runPromise(outcome(O.perform({ kind: "advance", parent: o0.head, input: { text: "end" } })))).over,
    "rule",
  )
  const N = create({ ...card, passages: [{ when: { all: [] }, note: "new dawn", boundary: true, end: true }] })
  const n0 = laid(N, card.greetings[0])
  const n = await Effect.runPromise(outcome(N.perform({ kind: "advance", parent: n0.head, input: { text: "day" } })))
  assert.equal(n.over, "passage")
  assert.equal(n.boundary, true)
  assert.equal(N.log.nodes.size, 3)
  assert.equal(decodeCard(card).passages?.length, 1)
  // A free narrator remembers the author's plan. The record sees only the scenes it wrote.
  {
    const plan = "下一幕让县令辞官，这幕先写送信"
    const prose = "信使把信递给了门房。"
    const scenes = { narrate: [] as string[], record: [] as string[] }
    let day = 0
    const s = makeSession({
      rows: () => ({}),
      card: {
        ...card,
        hasPlayerCharacter: false,
        passages: [{ ...card.passages![0], when: { path: "clock", is: 3 } }],
      },
      policy: { ceiling: 0, prewarm: 0, keep: 2, stride: 1 },
      model: () =>
        fake((o) => {
          const doc = readStage(o)
          if (doc.phase === "narrate") {
            scenes.narrate.push(said(o))
            return { text: prose }
          }
          if (doc.phase === "record") {
            scenes.record.push(said(o))
            return { text: JSON.stringify({ state: { clock: ++day }, events: ["收到了来信"] }) }
          }
          return defaultAnswer(doc)
        }),
    })
    const first = await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: null, input: { text: plan } })))
    const second = await Effect.runPromise(
      outcome(s.perform({ kind: "advance", parent: first.id, input: { text: "继续送信" } })),
    )
    const third = await Effect.runPromise(
      outcome(s.perform({ kind: "advance", parent: second.id, input: { text: "把信交给县令" } })),
    )
    assert.equal(third.passage, true)
    assert.ok(scenes.narrate[1].includes(plan))
    assert.equal(scenes.record.length, 3)
    for (const request of scenes.record) {
      assert.ok(request.includes(prose))
      assert.ok(!request.includes("辞官") && !request.includes("Player's line:"))
    }
  }
  // A passage whose prose fails leaves its node failed, the passage committed on the node it follows; the turn itself
  // stands, and the passage's prose narrated again in place lands without rerunning the player's record.
  const dynamic: Card = {
    ...card,
    passages: [{ when: { path: "clock", op: "gte", value: 1 }, note: "new dawn", boundary: true, patches: [clock(0)] }],
  }
  const R = makeSession({
    card: dynamic,
    rows: () => ({}),
    model: () =>
      fake((o) => {
        const doc = readStage(o)
        const passage = said(o).includes("new dawn")
        if (passage && doc.phase === "narrate" && failPassage) throw new Error("passage unavailable")
        if (doc.phase === "record" && !passage) records++
        return defaultAnswer(doc, passage ? {} : { state: { clock: 1 }, events: ["old day note"] })
      }),
  })
  const r0 = laid(R, dynamic.greetings[0])
  await Effect.runPromise(Stream.runDrain(R.perform({ kind: "advance", parent: r0.head, input: { text: "old day" } })))
  const failed = R.log.nodes.get(R.log.head!)!
  assert.equal(R.log.nodes.get(failed.parent!)?.stages?.passage?.status, "committed")
  assert.deepEqual([failed.passage, failed.proseStatus, failed.reply], [true, "failed", []])
  assert.match(failed.stages?.narrate?.error ?? "", /passage unavailable/)
  failPassage = false
  const r = await Effect.runPromise(outcome(R.perform({ kind: "runStage", node: failed.id, stage: "narrate" })))
  assert.equal(r.id, failed.id)
  assert.equal(records, 1)
  assert.equal(r.passage, true)
  assert.equal(r.stages?.record?.status, "committed")
  assert.equal(clockOf(R, r.id), 0)
  assert.equal(R.log.nodes.size, 3)
  // A boundary retires window deliveries, but permanent context and unlock floors survive the reset.
  const ldA = assemble(prepareCard({ ...card, lore: [entry] }, 0), theatersOff)
  const ld = makeDerived(
    () => ldA,
    () => ({ ceiling: 0, prewarm: 0, keep: 2, stride: 1 }),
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
      .map((d) => d.residency),
    ["permanent"],
  )
  assert.equal((ld.at(lp).context().lore as Record<string, { floor: number }>).secret.floor, 1)
  const longer = [
    ...lp.map((t, idx) => (idx === 0 ? { ...t, handoff: "day note handoff" } : t)),
    ...[3, 4, 5].map((id) => ({
      ...p,
      id: NodeId.make(id),
      parent: NodeId.make(id - 1),
      input: { text: `turn ${id}` },
      boundary: undefined,
      events: ["new epoch"],
      ...(id === 3 ? { handoff: "new epoch handoff" } : {}),
    })),
  ]
  assert.ok(ld.at(longer).summary()?.text.includes("new epoch handoff"))
  assert.ok(!ld.at(longer).summary()?.text.includes("day note handoff"))
  // The player's record under a failed passage stands; the story goes on from the failed node itself.
  assert.equal(R.timelineNode(failed.parent!).stages?.record?.status, "committed")
  failPassage = true
  await Effect.runPromise(Stream.runDrain(R.perform({ kind: "advance", parent: r.id, input: { text: "another day" } })))
  const failedPassage = R.log.nodes.get(R.log.head!)!
  assert.deepEqual([failedPassage.passage, failedPassage.proseStatus], [true, "failed"])
  assert.equal(R.log.nodes.get(failedPassage.parent!)!.stages?.record?.status, "committed")
  failPassage = false
  await Effect.runPromise(
    outcome(
      R.perform({ kind: "advance", parent: failedPassage.id, input: { text: "continue after a failed passage" } }),
    ),
  )
  assert.ok([...R.log.nodes.values()].some((t) => t.parent === failedPassage.id))
  // A dynamic passage reads its own opening and the new window from lookup through record, on the node written pending
  // before them.
  const dynamicCard: Card = {
    ...card,
    state: { ...card.state!, initial: { clock: 1, scene: { place: "old-world-place" } } },
    lore: [
      {
        id: "morning",
        layers: ["morning baseline", "fresh morning"],
        unlock: { all: [] },
        offer: { path: "clock", is: 0 },
      },
      // a judged entry: lookup's decision pass reads where the story stands (a plain one reads the line alone)
      { id: "dawn", layers: ["dawn"], judge: "天亮了吗？", unlock: { all: [] } },
      ...(["window", "permanent"] as const).map((residency) => ({
        id: residency,
        layers: [`${residency} baseline`, `${residency} evidence`],
        residency,
        unlock: { all: [] },
        offer: { path: "clock", is: 1 },
      })),
    ],
    passages: [
      {
        when: { path: "clock", op: "gte", value: 2 },
        note: "new morning",
        boundary: true,
        patches: [clock(0), { op: "replace", path: "/scene/place", value: "new-world-place" }],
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
        return {} // leave the ordinary lookup path active as well
      }),
    model: () =>
      fake((o) => {
        const doc = readStage(o)
        const opening = said(o).includes("new-world-place")
        if (opening) {
          openingPrompts.push({ phase: doc.phase, text: said(o) })
          if (failOpening && doc.phase === "narrate") throw new Error("opening unavailable")
        }
        if (doc.phase === "narrate") return { text: opening ? "new prose" : "old prose evidence" }
        return defaultAnswer(doc, opening ? {} : { state: { clock: 2 }, events: ["old note evidence"] })
      }),
  })
  const v0 = laid(V, dynamicCard.greetings[0])
  await Effect.runPromise(
    Stream.runDrain(V.perform({ kind: "advance", parent: v0.head, input: { text: "old input evidence" } })),
  )
  const failedOpening = V.log.head!
  assert.equal(V.log.nodes.get(failedOpening)!.proseStatus, "failed")
  assert.equal(V.timelineNode(V.log.nodes.get(failedOpening)!.parent!).stages?.passage?.status, "committed")
  assert.equal(V.log.nodes.size, 3)
  failOpening = false
  const v = await Effect.runPromise(outcome(V.perform({ kind: "runStage", node: failedOpening, stage: "narrate" })))
  assert.deepEqual([v.id, v.passage, v.proseStatus], [failedOpening, true, "generated"])
  assert.equal(V.log.nodes.size, 3)
  assert.deepEqual(V.context(v.id).state, { clock: 0, scene: { place: "new-world-place" } })
  for (const { phase, text } of openingPrompts) {
    assert.ok(!text.includes("old prose evidence"), phase)
    assert.ok(!text.includes("old input evidence"), phase)
    assert.ok(!text.includes("old note evidence"), phase)
    assert.ok(!text.includes("window evidence"), phase)
  }
  for (const phase of ["lookup", "narrate", "record"])
    assert.ok(
      openingPrompts.some((p) => p.phase === phase),
      phase,
    )
  assert.match(lookupDecisions[0], /old dawn/)
  const afterOpening = lookupDecisions.filter((state) => state.includes("new morning"))
  assert.ok(afterOpening.length > 0)
  for (const state of afterOpening) assert.doesNotMatch(state, /old prose evidence/)
  assert.ok(openingPrompts.some((p) => p.phase === "narrate" && p.text.includes("permanent evidence")))
  // A passage's node is written before its first call, committing the passage on the node it follows: a skip sent
  // while it narrates has nothing to decline (no stage listens for it), and the passage narrates on.
  let entered!: () => void
  let release!: () => void
  const ready = new Promise<void>((r) => {
    entered = r
  })
  const wait = new Promise<void>((r) => {
    release = r
  })
  const fast = fake((o) => defaultAnswer(readStage(o), tick))
  const original = fast.model as any
  const slow = {
    ...fast,
    model: Object.assign(Object.create(original), {
      doGenerate: async (o: any) => {
        if (JSON.stringify(o.prompt).includes("new dawn")) {
          entered()
          await wait
        }
        return original.doGenerate(o)
      },
      doStream: async (o: any) => {
        if (JSON.stringify(o.prompt).includes("new dawn")) {
          entered()
          await wait
        }
        return original.doStream(o)
      },
    }),
  }
  const Q = makeSession({ card: dynamic, rows: () => ({}), model: () => slow })
  const q0 = laid(Q, dynamic.greetings[0])
  const qs = makeSignal()
  const fiber = Effect.runFork(
    Stream.runCollect(Q.perform({ kind: "advance", parent: q0.head, input: { text: "day" } }, qs.signal)),
  )
  await ready
  const dawn = Q.log.nodes.get(Q.log.head!)!
  const q = dawn.parent!
  assert.deepEqual([dawn.passage, dawn.proseStatus], [true, "pending"])
  assert.equal(Q.timelineNode(q).stages?.passage?.status, "committed")
  assert.equal(qs.send({ kind: "skip", node: q, stage: "passage" }), false)
  release()
  await Effect.runPromise(Fiber.await(fiber))
  assert.equal(Q.timelineNode(q).stages?.passage?.status, "committed")
  assert.equal(Q.timelineNode(q).stages?.record?.status, "committed")
  assert.equal(Q.log.nodes.get(dawn.id)!.proseStatus, "generated")
  assert.equal(Q.log.nodes.size, 3)
  // After a dynamic node lands, a record failure belongs to that node; skipping it must leave no blocked ancestor.
  const C = makeSession({
    card: dynamicCard,
    rows: () => ({}),
    model: () =>
      fake((o) => {
        const doc = readStage(o)
        const opening = said(o).includes("new-world-place")
        if (opening && doc.phase === "record") throw new Error("opening record unavailable")
        return defaultAnswer(doc, { state: { clock: 2 } })
      }),
  })
  const c0 = laid(C, dynamicCard.greetings[0])
  await Effect.runPromise(outcome(C.perform({ kind: "advance", parent: c0.head, input: { text: "day" } })))
  const child = C.log.nodes.get(C.log.head!)!
  assert.equal(child.passage, true)
  assert.equal(C.timelineNode(child.id).stages?.record?.status, "failed")
  assert.equal(C.timelineNode(child.parent!).stages?.record?.status, "committed")
  await Effect.runPromise(Stream.runDrain(C.perform({ kind: "skipStage", node: child.id, stage: "record" })))
  await Effect.runPromise(outcome(C.perform({ kind: "advance", parent: child.id, input: { text: "continue" } })))
  // A theater asked again on a node reads the scene that node's own run read: a passage's opening, never its record.
  {
    const prompts: unknown[] = []
    const order: string[] = []
    const T = makeSession({
      card: {
        ...card,
        theaters: [
          {
            id: ProductId.make("track"),
            text: "Choose a track.",
            schema: { type: "array", items: { type: "string", "x-catalog": "tracks" } },
          },
        ],
        catalogs: [{ id: "tracks", items: [{ id: "pre" }, { id: "post", when: { path: "clock", is: 1 } }] }],
        passages: [{ when: { path: "clock", is: 1 }, note: "new day", patches: [clock(0)] }],
      },
      rows: () => theatersOff,
      model: () =>
        fake((o) => {
          const d = readStage(o)
          if (d.asked.includes("track")) {
            prompts.push([o.prompt, o.responseFormat])
            order.push("track")
          }
          return defaultAnswer(d, { ...tick, track: ["pre"] })
        }),
    })
    const child = await Effect.runPromise(outcome(T.perform({ kind: "advance", parent: null, input: { text: "day" } })))
    assert.deepEqual(order, ["track", "track"])
    assert.equal(child.passage, true)
    assert.equal(clockOf(T as never, child.id), 1)
    for (const [i, id] of [child.parent!, child.id].entries()) {
      await Effect.runPromise(
        outcome(T.perform({ kind: "runStage", node: id, stage: "theater", product: ProductId.make("track") })),
      )
      assert.deepEqual(prompts.at(-1), prompts[i])
      assert.ok(!JSON.stringify(prompts[i]).includes('"post"'))
    }
  }
})

let failPassage = true

let records = 0

// A hard boundary retires window deliveries, but permanent context and unlock floors survive reset.
const entry = {
  id: "secret",
  layers: ["secret"],
  unlock: { path: "clock", op: "gte", value: 1 },
  offer: { any: [] },
} as const

let failOpening = true

const openingPrompts: { phase: string; text: string }[] = []

test("a filtered dynamic ending lands its fragment without checking or polishing it", async () => {
  let streams = 0
  const model = fake((o) => {
    const d = readStage(o)
    if (d.phase === "narrate" && ++streams === 2) return { text: "partial ending", finishReason: "content-filter" }
    return defaultAnswer(d)
  })
  const { state: _state, ...chatNoState } = chat
  const session = makeSession({
    card: { ...chatNoState, guard: ["Check."], passages: [{ when: { all: [] }, note: "End it", end: true }] },
    rows: () => ({}),
    model: () => model,
  })
  const child = await Effect.runPromise(
    outcome(session.perform({ kind: "advance", parent: null, input: { text: "begin" } })),
  )
  assert.deepEqual(
    [child.passage, child.proseStatus, child.stages?.narrate?.status, child.stages?.record],
    [true, "truncated", "failed", undefined],
  )
})

test("static and dynamic passages commit parent passage:committed and child node in one atomic store write", async () => {
  for (const mode of ["static", "dynamic"] as const) {
    const writes: { node?: number; nodes?: readonly number[] }[] = []
    const passageCard: Card = {
      ...card,
      passages: [
        mode === "static"
          ? { when: { path: "clock", op: "gte", value: 1 }, text: "atomic dawn", boundary: true, patches: [clock(0)] }
          : { when: { path: "clock", op: "gte", value: 1 }, note: "atomic dawn", boundary: true, patches: [clock(0)] },
      ],
    }
    const session = makeSession({
      card: passageCard,
      rows: () => theatersOff,
      model: () => fake((o) => defaultAnswer(readStage(o), tick)),
      store: {
        read: () => undefined,
        write: (c) => {
          writes.push({ node: c.node?.id, nodes: c.nodes?.map((n) => n.id) })
        },
      },
    })
    const root = laid(session, passageCard.greetings[0])
    const child = await Effect.runPromise(
      outcome(session.perform({ kind: "advance", parent: root.head, input: { text: "go" } })),
    )
    assert.equal(child.passage, true)
    assert.equal(session.log.nodes.get(child.parent!)!.stages?.passage?.status, "committed")
    const passageWrite = writes.find((w) => w.node === child.id)
    assert.ok(passageWrite, `${mode}: expected write for passage child`)
    assert.deepEqual(
      passageWrite.nodes,
      [child.parent!],
      `${mode}: parent amendment must land in the same atomic write`,
    )
  }
})

test("skipStage('passage') racing after passage child lands still settles the child node", async () => {
  const sig = makeSignal()
  let skippedAfterLand = false
  const passageCard: Card = {
    ...card,
    passages: [
      { when: { path: "clock", op: "gte", value: 1 }, note: "race dawn", boundary: true, patches: [clock(0)] },
    ],
  }
  const session = makeSession({
    card: passageCard,
    rows: () => theatersOff,
    model: () => fake((o) => defaultAnswer(readStage(o), tick)),
    store: {
      read: () => undefined,
      write: (c) => {
        // Fire skipStage("passage") synchronously the instant the passage child commits to the store,
        // before emit({ kind: "change" }) yields back through skippable().
        if (c.node?.passage && c.node.parent !== null && !skippedAfterLand) {
          skippedAfterLand = true
          sig.send({ kind: "skip", node: c.node.parent, stage: "passage" })
        }
      },
    },
  })
  const root = laid(session, passageCard.greetings[0])
  const child = await Effect.runPromise(
    outcome(session.perform({ kind: "advance", parent: root.head, input: { text: "go" } }, sig.signal)),
  )
  assert.equal(skippedAfterLand, true)
  assert.equal(child.passage, true)
  assert.equal(session.log.nodes.get(child.parent!)!.stages?.passage?.status, "committed")
  assert.equal(session.log.nodes.get(child.id)!.stages?.record?.status, "committed")
})
