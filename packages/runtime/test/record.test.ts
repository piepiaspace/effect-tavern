import { committed, laid } from "../support/perform.ts"
import { test } from "vite-plus/test"
import { NodeId, ProductId, ResourceId } from "../src/ids.ts"
// End-to-end transaction semantics through the session's public interface: record's state draft, theaters, adjust.
import assert from "node:assert/strict"
import { fake, type FakeReply } from "@effect-tavern/provider"
import { Effect, Fiber, Schema, Stream } from "effect"
import { makeSession, outcome, type Turn, type Event } from "../src/session.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { checkValue } from "../src/author.ts"
import { holds } from "../src/cond.ts"
import { compileState, recordOutputSchema, type StateSpec } from "../src/state.ts"
import type { Theater } from "../src/theater.ts"
import * as Log from "../src/log.ts"
import { chat, theatersOff } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

// These scripted responses exercise the single-call JSON path, including interrupted doGenerate.
const singleRecord = () => ({ record: "direct" as const })
const json = (v: unknown): FakeReply => ({ text: JSON.stringify(v) })
const isStateRecord = (o: Parameters<typeof readStage>[0]) => {
  const d = readStage(o)
  return d.phase === "record" && !!d.schemas && "state" in d.schemas
}

test("Inactive theaters and passages have the same persistence cost as plain chat", async () => {
  const writes: Log.Change<Turn>[] = []
  const never = { any: [] }
  const { state: _state, ...stateless } = chat
  const T = makeSession({
    card: {
      ...stateless,
      theaters: [{ id: ProductId.make("scene"), text: "Scene", inputPhase: "postState", when: never }],
      passages: [{ when: never, text: "Next" }],
      fiction: [],
    },
    rows: () => theatersOff,
    model: () => fake(() => ({ text: "OK" })),
    store: { read: () => undefined, write: (change) => writes.push(change) },
  })
  for (const text of ["first", "second"]) {
    const node = await Effect.runPromise(outcome(T.perform({ kind: "advance", parent: T.log.head, input: { text } })))
    // the node written pending before its first call, then with what its lookup landed, then with its prose
    const looked = { lookup: { status: "committed" } }
    assert.deepEqual(
      writes.splice(0).map((c) => [c.node?.id, c.node?.proseStatus, c.node?.stages]),
      [
        [node.id, "pending", undefined],
        [node.id, "pending", looked],
        [node.id, "generated", looked],
      ],
    )
  }
})

test("Session edits and openings validate the complete resulting state", async () => {
  const state: StateSpec = {
    schema: {
      type: "object",
      properties: {
        list: { type: "array", items: { type: "string" }, maxItems: 1, "x-start": true },
      },
      required: ["list"],
    },
    initial: { list: ["one"] },
  }
  const T = makeSession({
    card: {
      ...chat,
      state,
      greetings: [{ text: "Start", patches: [{ op: "replace", path: "/list", value: ["one", "two"] }] }],
    },
    rows: () => theatersOff,
    model: () => fake((o) => defaultAnswer(readStage(o))),
  })
  const root = laid(T, { text: "Base" }).node!.id

  assert.throws(
    () =>
      committed(
        T.perform({ kind: "setField", node: root, patches: [{ op: "replace", path: "/list", value: ["one", "two"] }] }),
      ),
    /length of at most 1/i,
  )
  assert.deepEqual(T.context(root).state, { list: ["one"] })
  await assert.rejects(
    Effect.runPromise(Stream.runDrain(T.perform({ kind: "greet", greeting: 0 }))),
    /length of at most 1/i,
  )
  assert.equal(T.log.nodes.size, 1)
})

let replies: FakeReply[] = []

let narrations = 0

test("A failed record writes nothing; prose was persisted before record started", async () => {
  const model = fake((o) => {
    const d = readStage(o)
    if (isStateRecord(o)) {
      const r = replies.shift()
      if (!r) throw new Error("scripted record failure")
      return r
    }
    if (d.phase === "narrate") narrations++
    return defaultAnswer(d)
  })
  let saved: Log.Snapshot<Turn> | undefined
  const S = makeSession({
    card: chat,
    rows: () => theatersOff,
    execution: singleRecord,
    model: () => model,
    store: {
      read: () => saved,
      write: (_, log) => {
        saved = Log.snapshot(log)
      },
    },
  })
  const state = (id: NodeId) => S.context(id).state as any
  const go = () => Effect.runPromise(outcome(S.perform({ kind: "advance", parent: S.log.head, input: { text: "go" } })))
  replies = [json({ state: { people: [{ name: "李鹤", note: "警惕" }], scene: { place: "woods" } }, events: ["met"] })]
  const a = await go()
  assert.equal(a.stages?.record?.status, "committed")
  assert.deepEqual(a.record?.events, ["met"])
  assert.equal(a.record?.patches.length, 2)
  // a draft merges into the state: an object's keys it leaves out stay, an x-fold: append list grows
  assert.deepEqual(state(a.id).scene, { place: "woods", present: [] })
  assert.deepEqual(state(a.id).people, [{ name: "李鹤", note: "警惕" }])
  assert.ok(holds({ path: "scene.place", is: "woods" }, S.context(a.id)))
  replies = [
    json({ state: { people: [{ name: "王二", note: "路人" }], scene: { present: [{ name: "玩家", mood: "calm" }] } } }),
  ]
  const b = await go()
  assert.deepEqual(state(b.id).people, [
    { name: "李鹤", note: "警惕" },
    { name: "王二", note: "路人" },
  ])
  assert.deepEqual(state(b.id).scene, { place: "woods", present: [{ name: "玩家", mood: "calm" }] })
  assert.deepEqual(state(a.id).people, [{ name: "李鹤", note: "警惕" }])
  // A failed record call writes nothing; the prose was persisted before record started.
  replies = []
  await go()
  const failed = S.log.nodes.get(S.log.head!)!
  assert.equal(failed.stages?.record?.status, "failed")
  assert.match(failed.stages?.record?.error ?? "", /scripted record failure/)
  assert.ok(failed.reply.length)
  assert.equal(failed.record, undefined)
  assert.equal(state(failed.id).scene.place, "woods")
  assert.equal(saved!.nodes.at(-1)!.stages?.record?.status, "failed")
  const count = narrations
  replies = [json({ state: { scene: { place: "recovered" } } })]
  const retried = await Effect.runPromise(outcome(S.perform({ kind: "runStage", node: failed.id, stage: "record" })))
  assert.equal(retried.id, failed.id)
  assert.equal(retried.stages?.record?.status, "committed")
  assert.equal(narrations, count)
  assert.equal(state(retried.id).scene.place, "recovered")
  // A list item missing a required key does not decode: the record fails whole, nothing of it lands, and a record
  // asked for again writes the corrected draft.
  replies = [json({ state: { scene: { place: "partial" }, people: [{ name: "同名" }] } })]
  const broken = await go()
  assert.equal(broken.stages?.record?.status, "failed")
  assert.equal(broken.record, undefined)
  assert.equal(state(broken.id).scene.place, "recovered")
  replies = [json({ state: { people: [{ name: "同名", note: "未知" }] } })]
  const repaired = await Effect.runPromise(outcome(S.perform({ kind: "runStage", node: broken.id, stage: "record" })))
  assert.equal(repaired.stages?.record?.status, "committed")
  assert.equal(state(repaired.id).people.length, 3)
  // A value outside its bounds does not decode either.
  replies = [json({ state: { hp: 500 } })]
  const bounded = await go()
  assert.equal(bounded.stages?.record?.status, "failed")
  assert.equal(state(bounded.id).hp, 40)
  // A failed record is declined with a skip, and a record asked for again afterwards settles the node all the same.
  replies = []
  await go()
  const skipId = S.log.head!
  await Effect.runPromise(Stream.runDrain(S.perform({ kind: "skipStage", node: skipId, stage: "record" })))
  assert.equal(S.log.nodes.get(skipId)!.stages?.record?.status, "skipped")
  replies = [json({})]
  const resettled = await Effect.runPromise(outcome(S.perform({ kind: "runStage", node: skipId, stage: "record" })))
  assert.equal(resettled.stages?.record?.status, "committed")
  replies = [json({})]
  await go()
  // Branches use only ancestor patches.
  committed(S.perform({ kind: "checkout", node: a.id }))
  replies = [json({ state: { scene: { place: "branch" } } })]
  const branch = await Effect.runPromise(
    outcome(S.perform({ kind: "advance", parent: a.id, input: { text: "branch" } })),
  )
  assert.equal(state(branch.id).scene.place, "branch")
  assert.deepEqual(state(branch.id).people, [{ name: "李鹤", note: "警惕" }])
  assert.equal(state(retried.id).scene.place, "recovered")
  // A skip sent to the running record cuts it and writes skipped; an interrupted run writes nothing for it; a field set
  // meanwhile on the node or its parent does not stop the record from landing on the node as it stands then.
  for (const mode of ["skip", "cancel", "adjust", "ancestor"]) {
    let entered!: () => void
    let release!: () => void
    const ready = new Promise<void>((r) => {
      entered = r
    })
    const wait = new Promise<void>((r) => {
      release = r
    })
    const slow = { ...model } // use the existing SDK model, wrapped at doGenerate
    const original = model.model as any
    slow.model = Object.assign(Object.create(original), {
      doGenerate: async (o: any) => {
        if (readStage(o).phase === "record") {
          entered()
          await wait
        }
        return original.doGenerate(o)
      },
    })
    const T = makeSession({ execution: singleRecord, card: chat, rows: () => ({}), model: () => slow })
    replies = [json({ state: { foe: 25 } })]
    const parent = mode === "ancestor" ? laid(T, { text: "opening" }).node!.id : null
    const run = makeSignal()
    const fiber = Effect.runFork(
      Stream.runCollect(
        T.perform(
          { kind: "advance", parent: parent === null ? null : NodeId.make(parent), input: { text: "wait" } },
          run.signal,
        ),
      ),
    )
    await ready
    const node = T.log.head!
    assert.equal(T.log.nodes.get(node)!.stages?.record, undefined)
    if (mode === "skip") run.send({ kind: "skip", node, stage: "record" })
    else if (mode === "cancel") await Effect.runPromise(Fiber.interrupt(fiber))
    else
      committed(
        T.perform({
          kind: "setField",
          node: mode === "ancestor" ? parent! : node,
          patches: [{ op: "replace", path: "/hp", value: 20 }],
        }),
      )
    release()
    await Effect.runPromise(Fiber.await(fiber))
    assert.equal(
      T.log.nodes.get(node)!.stages?.record?.status,
      { skip: "skipped", cancel: undefined, adjust: "committed", ancestor: "committed" }[mode],
    )
    if (mode === "adjust" || mode === "ancestor") {
      const settled = T.context(node).state as any
      assert.deepEqual([settled.hp, settled.foe], [20, 25], mode)
    }
  }
  // Persist failures do not publish an in-memory commit.
  {
    const held = Log.hold<Turn>({
      read: () => undefined,
      write: () => {
        throw new Error("disk full")
      },
    })
    assert.throws(() => held.commit(Log.add(held.log, { ...a, parent: null })), /disk full/)
    assert.equal(held.log.nodes.size, 0)
  }
  // The unified read tree has one phase boundary: record facts become visible on the following turn.
  {
    const inWoods = { path: "scene.place", is: "woods" } as const
    const card = {
      ...chat,
      heading: "scene.place",
      state: {
        schema: {
          type: "object",
          properties: {
            score: { type: "integer", minimum: 0 },
            scene: { type: "object", properties: { place: { type: "string" } }, required: ["place"] },
          },
          required: ["score", "scene"],
        },
        initial: { score: 0, scene: { place: "inn" } },
      },
      theaters: [{ id: ProductId.make("people"), text: "People", inputPhase: "postState", when: inWoods }],
      fiction: [
        { id: "setting", text: "PLACE={{state.scene.place}} SCORE={{/score}}" },
        { id: "forest", text: "FOREST-ONLY", when: inWoods },
      ],
      lore: [{ id: "trail", layers: ["Hidden trail."], unlock: inWoods, offer: { any: [] } }],
    } as const
    const prompts: string[] = []
    const asked: string[][] = []
    const drafts = [{ state: { scene: { place: "woods" } } }, { state: { score: 1 } }]
    const M = fake((o) => {
      const d = readStage(o)
      if (d.phase === "narrate") prompts.push(JSON.stringify(o.prompt))
      if (isStateRecord(o)) {
        asked.push([])
        return json(drafts.shift())
      }
      if (d.phase === "record") asked.at(-1)!.push(...d.asked)
      return defaultAnswer(d, { people: "李鹤" })
    })
    const T = makeSession({ execution: singleRecord, card, rows: () => ({}), model: () => M })
    const one = await Effect.runPromise(outcome(T.perform({ kind: "advance", parent: null, input: { text: "enter" } })))
    assert.ok(prompts[0].includes("PLACE=inn SCORE=0"))
    assert.ok(!prompts[0].includes("FOREST-ONLY"))
    assert.deepEqual(asked[0], ["people"]) // its `when` holds on the state this turn recorded
    assert.deepEqual(one.theaters, { people: "李鹤" })
    assert.equal(T.node(one.id).heading, "woods")
    assert.deepEqual(T.node(one.id).playerCatalog, []) // unlocked model lore is not a player command
    const two = await Effect.runPromise(
      outcome(T.perform({ kind: "advance", parent: one.id, input: { text: "explore" } })),
    )
    assert.ok(prompts[1].includes("PLACE=woods SCORE=0"))
    assert.ok(prompts[1].includes("FOREST-ONLY"))
    assert.deepEqual(asked[1], ["people"])
    assert.deepEqual(two.theaters, { people: "李鹤" })
    assert.equal((T.context(two.id).state as any).score, 1)
    assert.equal((T.context(one.id).state as any).score, 0)
    assert.equal((T.activeContext(two.id).state as any).score, 1)
    const timeline = T.timeline()
    assert.deepEqual(
      timeline.nodes.map((n) => n.id),
      [one.id, two.id],
    )
    const light = T.timelineNode(two.id)
    assert.equal(light.heading, "woods")
    assert.equal(light.changeSummary.patches, 1)
    assert.deepEqual(T.detail(two.id).patches, [{ op: "replace", path: "/score", value: 1 }])
    // the full state is fetched on demand, never copied into timeline nodes (no view asks for it here)
    for (const key of ["turn", "state", "patches", "delivered", "playerCatalog"]) assert.ok(!(key in light), key)
    assert.ok(light.deliverySummary.every((d) => !("text" in d)))
    const heavy = T.node(two.id)
    const delivery = {
      resourceId: ResourceId.make("pack:p/guide"),
      title: "Guide",
      source: "pack" as const,
      revision: "v1",
      residency: "window" as const,
      text: "large body".repeat(10000),
    }
    const large = { score: 1, scene: { place: "large state".repeat(10000) } }
    const wire = T.projectTimeline({
      ...heavy,
      state: large,
      delivered: [delivery],
      turn: {
        ...heavy.turn,
        deliveries: [delivery],
        record: { patches: [{ op: "replace", path: "/scene/place", value: large.scene.place }], events: [] },
      },
    })
    assert.ok(JSON.stringify(wire).length < 2048)
    assert.ok(!JSON.stringify(wire).includes("large body"))
    assert.ok(!JSON.stringify(wire).includes("large state"))

    // record writes what the state is after the scene, not a delta: a correction on an ancestor does not carry
    // through a descendant that set the same field
    committed(T.perform({ kind: "setField", node: one.id, patches: [{ op: "replace", path: "/score", value: 5 }] }))
    assert.equal((T.activeContext(one.id).state as any).score, 5)
    assert.equal((T.activeContext(two.id).state as any).score, 1)
    assert.equal((T.detail(two.id).beforeState as any).score, 5)
    assert.deepEqual(T.detail(two.id).patches, [{ op: "replace", path: "/score", value: 1 }])
  }
  // Initialization rejects malformed fixed state; a draft's object merges key by key while a list it names is replaced.
  {
    const nested: StateSpec = {
      schema: {
        type: "object",
        properties: {
          details: {
            type: "object",
            properties: { a: { type: "string" }, b: { type: "string" } },
            required: ["a", "b"],
          },
          list: { type: "array", items: { type: "string" }, maxItems: 1 },
        },
        required: ["details", "list"],
      },
      initial: { details: { a: "a", b: "b" }, list: ["x"] },
    }
    assert.throws(() => compileState({ ...nested, initial: { details: { a: "incomplete" }, list: [] } }))
    assert.throws(() => compileState({ ...nested, initial: { details: { a: "a", b: "b" }, list: ["x", "y"] } }))
    const replies: unknown[] = [
      { state: { details: { a: "" }, list: [] } },
      { state: { details: { a: "new" }, list: ["x", "y"] } },
    ]
    const T = makeSession({
      card: { ...chat, state: nested },
      rows: () => ({}),
      execution: singleRecord,
      model: () => fake((o) => (isStateRecord(o) ? json(replies.shift()) : defaultAnswer(readStage(o)))),
    })
    const one = await Effect.runPromise(outcome(T.perform({ kind: "advance", parent: null, input: { text: "go" } })))
    assert.deepEqual(T.context(one.id).state, { details: { a: "", b: "b" }, list: [] })
    const two = await Effect.runPromise(outcome(T.perform({ kind: "advance", parent: one.id, input: { text: "go" } })))
    assert.equal(two.stages?.record?.status, "failed")
    assert.deepEqual(T.context(two.id).state, { details: { a: "", b: "b" }, list: [] })
  }
  // Catalogs: a pick is an enum of the items whose \`when\` holds this turn. One track at most is a list of max 1: \`[]\`
  // answers "none" with no dummy option. An id filtered out does not decode (the theater fails and can be asked
  // again); a catalog with no survivor drops its theater from the turn, no call made.
  {
    const bgm: Theater = {
      id: ProductId.make("bgm"),
      text: "the track for this scene, if it changes",
      inputPhase: "postState",
      schema: { type: "array", maxItems: 1, items: { type: "string", "x-catalog": "bgm" } },
    }
    const battle = { id: "battle", when: { path: "hp", op: "lt", value: 10 } } as const
    const catalogs = [
      { id: "bgm", baseUrl: "https://a/", items: [{ id: "calm", variants: ["c1.ogg", "c2.ogg"] }, battle] },
    ]
    const asked: string[][] = []
    const picks: unknown[] = []
    const M = fake((o) => {
      const d = readStage(o)
      if (isStateRecord(o)) return json({})
      if (d.phase !== "record") return defaultAnswer(d)
      asked.push(d.asked)
      return json({ bgm: picks.shift() })
    })
    const T = makeSession({
      execution: singleRecord,
      card: { ...chat, catalogs, theaters: [bgm] },
      rows: () => ({}),
      model: () => M,
    })
    const turn = (parent: number | null) =>
      Effect.runPromise(
        outcome(
          T.perform({ kind: "advance", parent: parent === null ? null : NodeId.make(parent), input: { text: "go" } }),
        ),
      )
    picks.push(["battle"]) // battle: hp is 40, filtered out
    const one = await turn(null)
    assert.equal(one.stages?.theater?.status, "failed")
    assert.deepEqual(one.stages?.theater?.failedProducts, ["bgm"])
    assert.ok(!("bgm" in one.theaters))
    assert.ok(asked[0].includes("bgm"))
    picks.push(["calm"])
    const fixed = await Effect.runPromise(
      outcome(T.perform({ kind: "runStage", node: one.id, stage: "theater", product: ProductId.make("bgm") })),
    )
    assert.deepEqual(fixed.theaters.bgm, ["calm"])
    assert.equal(fixed.stages?.theater?.status, "committed")
    picks.push([]) // no pick
    const two = await turn(one.id)
    assert.equal(two.stages?.theater?.status, "committed")
    assert.deepEqual(two.theaters.bgm, [])
    assert.equal(picks.length, 0)
    // only \`battle\`, which does not hold: the theater leaves the turn, nothing is asked of it
    const N = makeSession({
      card: { ...chat, catalogs: [{ id: "bgm", items: [battle] }], theaters: [bgm] },
      rows: () => theatersOff,
      execution: singleRecord,
      model: () => M,
    })
    const callsBefore = asked.length
    const none = await Effect.runPromise(outcome(N.perform({ kind: "advance", parent: null, input: { text: "go" } })))
    assert.equal(none.stages?.theater, undefined)
    assert.equal(asked.length, callsBefore)
    assert.ok(!("bgm" in none.theaters))
  }
  // A state field drawn from a catalog: the record may name only an item open at this state; the rest of the draft is
  // free, and a view reads the stored pick as its image.
  {
    const face = { type: "string", "x-catalog": "faces" }
    const card = {
      ...chat,
      state: {
        schema: {
          type: "object",
          properties: {
            open: { type: "boolean" },
            scene: { type: "object", properties: { face, name: { type: "string" } }, required: ["face", "name"] },
            people: {
              type: "array",
              items: { type: "object", properties: { face, name: { type: "string" } }, required: ["face", "name"] },
            },
          },
          required: ["open", "scene", "people"],
        },
        initial: { open: false, scene: { face: "ri", name: "ri" }, people: [{ face: "ri", name: "ri" }] },
      },
      catalogs: [
        {
          id: "faces",
          kind: "image",
          baseUrl: "https://example.com",
          items: [{ id: "ri", when: { path: "open", is: true }, variants: ["ri.png"] }],
        },
      ],
      views: [
        {
          id: "faces",
          html: '<div data-media="faces:state.scene.face"></div><div data-each="state.people" data-as="p"><div data-media="faces:p.face"></div></div>',
        },
      ],
      heading: "scene.name",
      fiction: [],
      greetings: [],
    } as const
    assert.deepEqual(
      checkValue(card).diagnostics.filter((d) => d.level === "error"),
      [],
    )
    const compiled = compileState(card.state)
    // what the record call decodes its answer as (calls.ts `object`): a closed pick is no key of the draft at all
    const decodes = (open: boolean, draft: unknown) => {
      const schema = recordOutputSchema(compiled, card.catalogs, (when) => holds(when as never, { state: { open } }))
      try {
        return Schema.decodeUnknownSync(schema as Schema.Codec<unknown>)(draft)
      } catch {
        return undefined
      }
    }
    assert.deepEqual(decodes(false, { state: { scene: { name: "new" } } }), { state: { scene: { name: "new" } } })
    assert.deepEqual(decodes(false, { state: { scene: { face: "ri", name: "new" } } }), {
      state: { scene: { name: "new" } },
    })
    assert.deepEqual(decodes(false, { state: { people: [{ face: "ri", name: "new" }] } }), { state: {} })
    const open = { state: { scene: { face: "ri" }, people: [{ face: "ri", name: "new" }] } }
    assert.deepEqual(decodes(true, open), open)
    assert.equal(decodes(true, { state: { scene: { face: "unknown" } } }), undefined)
  }
  // A dynamic opening's own patches stand before narration and record; the record's draft lands on them and the
  // player's correction is the last write.
  {
    const opening = (place: string) => ({ op: "replace" as const, path: "/scene/place", value: place })
    const used = { path: "scene.place", is: "OPENING" }
    const card = {
      ...chat,
      fiction: [{ id: "door", when: used, text: "OPEN_FIXTURE_DOOR" }],
      greetings: [{ note: "unlock", patches: [opening("OPENING")] }],
      lore: [],
    }
    const prompts = new Map<string, string>()
    const T = makeSession({
      card,
      rows: () => theatersOff,
      execution: singleRecord,
      model: () =>
        fake((o) => {
          const doc = readStage(o)
          prompts.set(doc.phase, JSON.stringify(o.prompt))
          if (isStateRecord(o)) return json({ state: { scene: { place: "MODEL" } } })
          return defaultAnswer(doc)
        }),
    })
    await assert.rejects(
      Effect.runPromise(Stream.runDrain(T.perform({ kind: "greet", greeting: 0, patches: [opening("forged")] }))),
      /player sets at the start/,
    )
    const n = T.node((await Effect.runPromise(outcome(T.perform({ kind: "greet", greeting: 0 })))).id)
    assert.ok(prompts.get("narrate")?.includes("OPEN_FIXTURE_DOOR"))
    assert.ok(prompts.get("record")?.includes("OPENING"))
    assert.deepEqual(n.turn.pre?.patches, [opening("OPENING")])
    assert.deepEqual(n.turn.record?.patches, [opening("MODEL")])
    assert.equal((T.context(n.id).state as any).scene.place, "MODEL")
    committed(T.perform({ kind: "setField", node: n.id, patches: [opening("manual")] }))
    assert.equal((T.context(n.id).state as any).scene.place, "manual")
    assert.deepEqual(T.detail(n.id).patches, [opening("manual")])
    assert.equal(T.timelineNode(n.id).changeSummary.patches, 1)
    assert.throws(
      () =>
        committed(
          T.perform({ kind: "setField", node: n.id, patches: [{ op: "replace", path: "/nowhere", value: 1 }] }),
        ),
      /unknown state path/,
    )
    // one bad op refuses the whole correction
    assert.throws(() =>
      committed(
        T.perform({
          kind: "setField",
          node: n.id,
          patches: [opening("rollback"), { op: "replace", path: "/hp", value: "full" }],
        }),
      ),
    )
    assert.equal((T.context(n.id).state as any).scene.place, "manual")
    const ancestor = laid(T, { text: "root" }).node!.id
    const child = await Effect.runPromise(
      outcome(T.perform({ kind: "advance", parent: ancestor, input: { text: "unlock" } })),
    )
    assert.ok(
      committed(
        T.perform({ kind: "setField", node: ancestor, patches: [{ op: "replace", path: "/bond", value: 5 }] }),
      ).invalidated?.includes(child.id),
    )
    assert.equal((T.context(child.id).state as any).bond, 5)
    assert.equal((T.context(child.id).state as any).scene.place, "MODEL")
  }
})

// A child's opening patch replays over whatever its ancestor now holds: the parent's correction reaches it.
test("An opening's patches replay over an ancestor's later correction", () => {
  const before = [{ name: "Lawrence", mood: "calm" }]
  const after = [{ name: "Lawrence", mood: "tense" }]
  const T = makeSession({
    card: chat,
    rows: () => theatersOff,
    model: () => fake((o) => defaultAnswer(readStage(o))),
  })
  const root = laid(T, { text: "Start", patches: [{ op: "replace", path: "/scene/present", value: before }] }).node!.id
  const child = laid(T, { text: "Enter", patches: [{ op: "replace", path: "/scene/present", value: after }] }, root)
    .node!.id
  assert.deepEqual(T.detail(child).patches, [{ op: "replace", path: "/scene/present/0/mood", value: "tense" }])
  assert.deepEqual(
    committed(
      T.perform({
        kind: "setField",
        node: root,
        patches: [{ op: "replace", path: "/scene/place", value: "pavilion" }],
      }),
    ).invalidated,
    [child],
  )
  assert.deepEqual((T.context(child).state as any).scene, { place: "pavilion", present: after })
  // an op whose path the correction removed: a replace of a gone key adds it, an op under a gone parent is dropped,
  // and the story still reads
  const leaf = laid(
    T,
    {
      text: "Later",
      patches: [
        { op: "replace", path: "/scene/present/0/mood", value: "calm" },
        { op: "replace", path: "/scene/place", value: "ford" },
      ],
    },
    child,
  ).node!.id
  committed(
    T.perform({ kind: "setField", node: child, patches: [{ op: "replace", path: "/scene/present", value: [] }] }),
  )
  assert.deepEqual((T.context(leaf).state as any).scene, { place: "ford", present: [] })
  assert.equal(T.timeline().nodes.length, 3)
})

// A record's draft is validated after it merges: an append past the list's bound fails the record, nothing lands.
test("A draft that merges past the schema fails the record and writes nothing", async () => {
  const card = {
    ...chat,
    heading: undefined,
    state: {
      schema: {
        type: "object",
        properties: { log: { type: "array", "x-fold": "append", maxItems: 1, items: { type: "string" } } },
        required: ["log"],
      },
      initial: { log: ["a"] },
    },
  }
  const T = makeSession({
    card,
    rows: () => ({}),
    execution: singleRecord,
    model: () => fake((o) => (isStateRecord(o) ? json({ state: { log: ["b"] } }) : defaultAnswer(readStage(o)))),
  })
  const calls: Extract<Event, { kind: "call" }>[] = []
  const t = await Effect.runPromise(
    outcome(
      T.perform({ kind: "advance", parent: null, input: { text: "go" } }).pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.kind === "call") calls.push(event)
          }),
        ),
      ),
    ),
  )
  assert.equal(t.stages?.record?.status, "failed")
  assert.ok(calls.find((call) => call.phase === "record")?.fault)
  assert.match(t.stages?.record?.error ?? "", /at most 1/)
  assert.equal(t.record, undefined)
  assert.deepEqual(T.context(t.id).state, { log: ["a"] })
})
