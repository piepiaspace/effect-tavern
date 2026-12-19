import { laid } from "../support/perform.ts"
import { test } from "vite-plus/test"
import { PackId, ResourceId, type NodeId } from "../src/ids.ts"
import { windowBudget, type WindowBudget } from "../src/budget.ts"
import * as Log from "../src/log.ts"
import assert from "node:assert/strict"
import { fake } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { narratorMessages, projectModelTranscript, resolveDeterministicWindow } from "../src/projection.ts"
import { chat, full } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { decodeLayer, type Rows } from "../src/layer.ts"
import { decodeCard } from "../src/card.ts"

const card = {
  ...chat,
  lore: [
    { id: "secret", layers: ["MODEL SECRET"], unlock: { all: [] }, offer: { any: [] } },
    {
      id: "guide",
      access: { model: false, player: true },
      residency: "turn" as const,
      layers: ["GUIDE ONE", "GUIDE TWO", "LOCKED GUIDE"],
      unlock: [{ all: [] }, { all: [] }, { any: [] }],
      offer: { all: [] },
    },
    {
      id: "locked",
      access: { model: true, player: true },
      layers: ["LOCKED"],
      unlock: { any: [] },
      offer: { any: [] },
    },
    {
      id: "p/auto",
      access: { model: true, player: true },
      layers: ["COLLIDING SECRET"],
      unlock: { any: [] },
      offer: { any: [] },
    },
  ],
}
test("the retired manual invoke is refused", async () => {
  assert.throws(
    () => decodeLayer({ id: "old", name: "Old", entries: [{ id: "x", text: "hidden", invoke: "manual" }] }),
    /no longer supported/,
  )
  assert.throws(() => decodeCard({ ...card, lore: [{ ...card.lore[0], invoke: "manual" }] }), /no longer supported/)
  let rows: Rows = {
    pack: {
      id: PackId.make("p"),
      name: "P",
      entries: [
        {
          id: "always",
          title: "常驻规范",
          tag: "perspective",
          summary: "每轮驻留的叙事底线",
          text: "ALWAYS BODY",
          activation: "always",
        },
        {
          id: "manual",
          title: "手动小剧场",
          tag: "perspective",
          summary: "仅玩家通过菜单调用",
          text: "MANUAL BODY",
          access: { model: false, player: true },
          residency: "turn",
          sections: [{ id: "s1", title: "子节", text: "MANUAL SECTION" }],
        },
        { id: "auto", text: "AUTO BODY" },
        { id: "permanent", text: "PERMANENT BODY", residency: "permanent" },
      ],
    },
  }
  const model = fake((o) => {
    const doc = readStage(o)
    if (
      doc.phase === "lookup" &&
      o.prompt.some((m) => typeof m.content === "string" && m.content.includes("pack:p/manual#s1"))
    ) {
      return doc.tools.includes("run_code")
        ? {
            text: "",
            toolCalls: [
              {
                name: "run_code",
                input: { code: 'return { kind: "commit", value: { deliver: ["pack:p/manual#s1"] } }' },
              },
            ],
          }
        : { text: JSON.stringify({ deliver: ["pack:p/manual#s1"] }) }
    }
    return defaultAnswer(doc, { notes: "a note", scene: { place: "Here", present: [] }, people: [] })
  })
  let budget: WindowBudget = { ...windowBudget(), stride: 1 }
  const S = makeSession({
    card,
    rows: () => rows,
    model: () => model,
    window: () => ({ budget }),
  })
  // room for the last two exchanges before a turn, so the window moves on as the loop below advances
  const keepTwo = (head: NodeId) => {
    const kept = projectModelTranscript(Log.chain(S.log, head)).slice(-2)
    budget = { ...budget, player: kept.reduce((s, e) => s + e.tokens, 0) }
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const g = laid(S, { text: "Opening" }).node!
      assert.deepEqual(
        S.node(g.id).playerCatalog.map((e) => [e.resourceId, e.title, e.summary]),
        [
          ["card:guide", "", undefined],
          ["pack:p/manual", "手动小剧场", "仅玩家通过菜单调用"],
          ["pack:p/auto", "", undefined],
          ["pack:p/permanent", "", undefined],
        ],
      )
      const refused = yield* Effect.forEach(["card:secret", "card:locked", "pack:p/always", "card:missing"], (id) =>
        Effect.exit(
          go(S.perform({ kind: "advance", parent: g.id, input: { text: "read", invoke: [ResourceId.make(id)] } })),
        ),
      )
      for (const exit of refused) assert.equal(exit._tag, "Failure")
      assert.equal(calls.length, 0)
      const t = yield* go(
        S.perform({
          kind: "advance",
          parent: g.id,
          input: {
            text: "read",
            invoke: [
              ResourceId.make("card:guide"),
              ResourceId.make("pack:p/manual"),
              ResourceId.make("pack:p/auto"),
              ResourceId.make("pack:p/permanent"),
            ],
          },
        }),
      )
      assert.deepEqual(
        calls.map((c) => c.phase),
        ["lookup", "narrate", "record"],
      )
      assert.ok(text("narrate").includes("GUIDE TWO") && !text("narrate").includes("LOCKED GUIDE"))
      assert.ok(text("narrate").includes("MANUAL BODY") && text("narrate").includes("ALWAYS BODY"))
      assert.ok(!text("narrate").includes("MODEL SECRET"))
      assert.ok(!S.node(t.id).playerCatalog.some((e) => e.resourceId === "card:p/auto"))
      assert.ok(!text("narrate").includes("COLLIDING SECRET"))
      assert.equal(
        narratorMessages(
          resolveDeterministicWindow(projectModelTranscript([g.turn, t]), { ceiling: null, stride: 1 }).entries,
        ).filter((m) => m.role === "user").length,
        1,
      )
      const tagged = rows.pack!
      const withTags = calls.map((c) => c.msgs)
      rows = { ...rows, pack: { ...tagged, entries: tagged.entries!.map(({ tag: _tag, ...entry }) => entry) } }
      yield* go(S.perform({ kind: "advance", parent: g.id, input: t.input }))
      assert.deepEqual(
        calls.map((c) => c.msgs),
        withTags,
      )
      rows = { ...rows, pack: tagged }
      const next = yield* go(S.perform({ kind: "advance", parent: t.id, input: { text: "continue" } }))
      assert.ok(!text("narrate").includes("GUIDE ONE") && !text("narrate").includes("MANUAL BODY"))
      assert.ok(text("narrate").includes("AUTO BODY") && text("lookup").includes("AUTO BODY"))
      const pack = rows.pack!
      rows = {
        ...rows,
        pack: { ...pack, entries: pack.entries!.map((e) => (e.id === "manual" ? { ...e, residency: "window" } : e)) },
      }
      const drill = yield* go(
        S.perform({
          kind: "advance",
          parent: g.id,
          input: { text: "", note: "请参考子节。", invoke: [ResourceId.make("pack:p/manual")] },
        }),
      )
      assert.deepEqual(
        drill.deliveries.map((d) => d.resourceId),
        ["pack:p/manual", "pack:p/manual#s1"],
      )
      assert.ok(text("narrate").includes("MANUAL SECTION"))
      yield* Effect.reduce(
        [1, 2, 3, 4],
        () => next,
        (last) => {
          keepTwo(last.id)
          return go(S.perform({ kind: "advance", parent: last.id, input: { text: "continue" } }))
        },
      )
      assert.ok(!text("narrate").includes("AUTO BODY"))
      assert.ok(text("narrate").includes("PERMANENT BODY"))
      const frozen = structuredClone(t.deliveries)
      const mounted = rows.pack!
      rows = {
        ...rows,
        pack: {
          ...mounted,
          entries: mounted.entries!.map((e) =>
            e.id === "always" ? { ...e, access: { model: true, player: true } } : e,
          ),
        },
      }
      const pinned = yield* go(
        S.perform({
          kind: "advance",
          parent: g.id,
          input: { text: "read", invoke: [ResourceId.make("pack:p/always")] },
        }),
      )
      assert.deepEqual(pinned.deliveries, [])
      assert.deepEqual(S.timelineNode(pinned.id).invocations, [
        { resourceId: "pack:p/always", title: "常驻规范", source: "pack" },
      ])
      rows = { ...rows, pack: { ...mounted, entries: mounted.entries!.map((e) => ({ ...e, enabled: false })) } }
      const disabled = yield* go(S.perform({ kind: "advance", parent: t.id, input: { text: "continue" } }))
      assert.deepEqual(disabled.deliveries, [])
      for (const phase of ["lookup", "narrate"])
        assert.doesNotMatch(text(phase), /PERMANENT BODY|AUTO BODY|ALWAYS BODY|MANUAL SECTION/)
      const afterDrill = yield* go(S.perform({ kind: "advance", parent: drill.id, input: { text: "continue" } }))
      assert.deepEqual(afterDrill.deliveries, [])
      assert.doesNotMatch(text("narrate"), /MANUAL BODY|MANUAL SECTION/)
      assert.doesNotMatch(text("lookup"), /MANUAL BODY|MANUAL SECTION/)
      const rewordDisabled = yield* go(S.perform({ kind: "reword", node: drill.id }))
      assert.deepEqual(rewordDisabled.deliveries, drill.deliveries)
      assert.ok(text("narrate").includes("MANUAL SECTION"))
      rows = {}
      assert.deepEqual(S.node(t.id).delivered, frozen)
      const rerun = yield* go(S.perform({ kind: "reword", node: t.id }))
      assert.deepEqual(rerun.deliveries, frozen)
      assert.ok(text("narrate").includes("MANUAL BODY"))
      assert.deepEqual(
        S.node(t.id).playerCatalog.map((e) => e.resourceId),
        ["card:guide"],
      )
      const replay = makeSession({
        card: { ...card, lore: [] },
        rows: () => ({}),
        model: () => model,
        store: { read: () => ({ nodes: [...S.log.nodes.values()], head: t.id }), write: () => {} },
      })
      const oldTurn = JSON.parse(JSON.stringify(t))
      oldTurn.input.invoke = ["pack:", "pack:a#b#c", "pack:p/manual"]
      const historic = makeSession({
        card,
        rows: () => ({}),
        model: () => model,
        store: {
          read: () => ({ nodes: [...S.log.nodes.values()].map((n) => (n.id === t.id ? oldTurn : n)), head: t.id }),
          write: () => {},
        },
      })
      assert.deepEqual(
        historic.timelineNode(t.id).invocations.map((chip) => chip.resourceId),
        ["pack:p/manual"],
      )
      yield* go(replay.perform({ kind: "reword", node: t.id }))
      assert.ok(text("narrate").includes("GUIDE TWO")) // card changes cannot rewrite frozen deliveries
      // Chip-only editing is a real turn: check and record run, not the greeting edit shortcut.
      const active = makeSession({ card: { ...full, lore: card.lore }, rows: () => ({}), model: () => model })
      const rejected = yield* Effect.forEach(["", "   "], (text) =>
        Effect.exit(go(active.perform({ kind: "advance", parent: null, input: { text } }))),
      )
      for (const exit of rejected) assert.equal(exit._tag, "Failure")
      assert.equal(calls.length, 0)
      const a = yield* go(
        active.perform({
          kind: "advance",
          parent: null,
          input: { text: "read", invoke: [ResourceId.make("card:guide")] },
        }),
      )
      yield* go(active.perform({ kind: "edit", node: a.id, text: "Edited chip-only turn" }))
      assert.deepEqual(
        calls.map((c) => c.phase),
        ["record"],
      )
      assert.ok(text("record").includes("Edited chip-only turn"))
      const kept = yield* go(
        S.perform({
          kind: "edit",
          node: next.id,
          input: { text: "continue", invoke: [ResourceId.make("card:guide")] },
        }),
      )
      assert.ok(kept.deliveries.some((d) => d.resourceId === "card:guide" && d.text.includes("GUIDE TWO")))
      assert.equal(S.timelineNode(kept.id).invocations[0]?.resourceId, "card:guide")
      assert.ok(!text("record").includes("GUIDE TWO"))
      assert.equal(
        (yield* Effect.exit(
          go(
            S.perform({
              kind: "edit",
              node: next.id,
              input: { text: "continue", invoke: [ResourceId.make("card:secret")] },
            }),
          ),
        ))._tag,
        "Failure",
      )
      assert.equal(calls.length, 0)
    }),
  )
})

test("invocation-only turn is accepted and sends Continue. as the user message", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const model = fake((o) => defaultAnswer(readStage(o)))
      const S = makeSession({ card, rows: () => ({}), model: () => model })
      const landed = yield* go(
        S.perform({ kind: "advance", parent: null, input: { text: "", invoke: [ResourceId.make("card:guide")] } }),
      )
      assert.ok(landed)
      const narrate = calls.find((c) => c.phase === "narrate")
      assert.ok(narrate)
      const userMsgs = narrate.msgs.filter((m) => m.role === "user")
      assert.ok(userMsgs.length > 0)
      assert.ok(userMsgs.every((m) => typeof m.content === "string" && m.content.trim().length > 0))
      assert.ok(userMsgs.some((m) => m.content === "Continue."))
      assert.ok(text("narrate").includes("GUIDE ONE"))
      const swiped = yield* go(S.perform({ kind: "swipe", node: landed.id }))
      assert.ok(swiped)
    }),
  )
})

let calls: Extract<Event, { kind: "call" }>[] = []

const go = (s: Stream.Stream<Event, unknown>) => {
  calls = []
  return outcome(
    s.pipe(
      Stream.tap((e) =>
        Effect.sync(() => {
          if (e.kind === "call") calls.push(e)
        }),
      ),
    ),
  )
}

const text = (phase: string) => JSON.stringify(calls.filter((c) => c.phase === phase).map((c) => c.msgs))
