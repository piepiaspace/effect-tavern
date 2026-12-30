import { test } from "vite-plus/test"
import { NodeId, ProductId, ResourceId } from "@effect-tavern/runtime/src/ids.ts"
import { compileState } from "@effect-tavern/runtime/src/state.ts"
import assert from "node:assert/strict"
import type { Cond } from "@effect-tavern/runtime/src/cond.ts"
import type { TurnDetail } from "@effect-tavern/runtime/src/projection.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { timelineNode, token } from "./fixtures.ts"
import {
  apart,
  channelOf,
  demandable,
  fieldChanged,
  fields,
  heading,
  lineOf,
  marked,
  parentOf,
  reading,
  record,
  sceneOf,
  status,
  suggestions,
  versions,
  whens,
  type Element,
} from "../src/record.ts"
const compiled = compileState({
  schema: {
    type: "object",
    properties: {
      hp: { type: "integer", minimum: 0, maximum: 100, "x-label": "体力", "x-group": "Body" },
      foe: { type: "integer", minimum: 0 },
      mood: { type: "string", enum: ["low", "mid", "high"], "x-group": "Body" },
      scene: { type: "object", properties: { place: { type: "string", "x-label": "地点" } } },
      log: { type: "array", items: { type: "string" }, "x-fold": "append", "x-label": "纪事" },
      secret: { type: "integer", "x-hidden": true },
    },
  },
  initial: { hp: 40, foe: 30, mood: "low", log: [] },
})
// A meter is a scale when it reaches below zero or has two or more stages, else a gauge; the field's `x-view` overrides
const meter = (
  f: { min: number; max: number; view?: "gauge" | "scale" },
  whens: readonly (Cond | undefined)[] = [],
) => {
  const x = { type: "integer", minimum: f.min, maximum: f.max, ...(f.view && { "x-view": f.view }) }
  const node = compileState({ schema: { type: "object", properties: { x } }, initial: {} }).resolvePointer("/x")!
  return reading(node, 0, 0, whens) as Extract<Element, { kind: "meter" }>
}
test("a composer list is offered above the input box, whatever its id; a 小剧场 list is not", () => {
  assert.deepEqual([meter({ min: 0, max: 100 }).cuts, meter({ min: 0, max: 100 }).scale], [[], false])
  assert.equal(meter({ min: 0, max: 10 }, [{ path: "x", op: "gte", value: 6 }]).scale, false)
  assert.equal(
    meter({ min: 0, max: 10 }, [
      { path: "x", op: "gte", value: 3 },
      { path: "x", op: "lt", value: 6 },
    ]).scale,
    true,
  )
  assert.deepEqual(meter({ min: -30, max: 100 }).cuts, [0])
  assert.equal(meter({ min: -30, max: 100 }).scale, true)
  assert.equal(
    meter({ min: 0, max: 100, view: "gauge" }, [
      { path: "x", op: "lt", value: 30 },
      { path: "x", op: "lt", value: 60 },
    ]).scale,
    false,
  )
  assert.equal(meter({ min: 0, max: 100, view: "scale" }).scale, true)
  const detail: TurnDetail = {
    id: NodeId.make(1),
    sources: [],
    notes: [],
    freshTurns: 0,
    deliveries: [
      {
        resourceId: ResourceId.make("card:li"),
        revision: "v1",
        title: "Li",
        text: "a clue",
        source: "card",
        residency: "window",
      },
    ],
    // patches in no particular order: the ledger reads them in the card's
    patches: [
      { op: "replace", path: "/mood", value: "high" },
      { op: "replace", path: "/hp", value: 30 },
      { op: "replace", path: "/foe", value: 20 },
      { op: "add", path: "/scene", value: { place: "渡口" } },
      { op: "add", path: "/log/1", value: "过江" },
      { op: "add", path: "/extra", value: 1 },
    ],
    beforeState: { hp: 40, foe: 30, mood: "low", log: ["启程"] },
    afterState: { hp: 30, foe: 20, mood: "high", scene: { place: "渡口" }, log: ["启程", "过江"], extra: 1 },
    events: [],
    theaters: {},
  }
  assert.deepEqual(record(compiled, detail), [
    { kind: "meter", path: "/hp", label: "体力", min: 0, max: 100, was: 40, now: 30, cuts: [], scale: false },
    { kind: "value", path: "/foe", label: "foe", was: 30, now: 20 },
    { kind: "steps", path: "/mood", label: "mood", options: ["low", "mid", "high"], was: 0, now: 2 },
    // an object written whole is read by its own fields
    { kind: "value", path: "/scene/place", label: "地点", was: undefined, now: "渡口" },
    // an appended chronicle shows what it gained
    {
      kind: "data",
      path: "/log",
      label: "纪事",
      value: ["过江"],
      schema: { type: "array", items: { type: "string" }, "x-fold": "append", "x-label": "纪事" },
    },
    // a path no field covers still shows
    { kind: "value", path: "/extra", label: "extra", was: undefined, now: 1 },
    { kind: "clue", id: "card:li", text: "a clue" },
  ])
  assert.equal(fields(compiled, detail).length, 6)
  // a list rewritten, not appended to, is shown as it now is
  assert.deepEqual(
    fields(compiled, {
      patches: [{ op: "replace", path: "/log/0", value: "改" }],
      beforeState: { log: ["启程"] },
      afterState: { log: ["改"] },
    }),
    [
      {
        kind: "data",
        path: "/log",
        label: "纪事",
        value: ["改"],
        schema: { type: "array", items: { type: "string" }, "x-fold": "append", "x-label": "纪事" },
      },
    ],
  )
  assert.deepEqual(
    status(compiled, { hp: 30, foe: 20, mood: "high", log: ["启程"], secret: 3 }).map((g) => [
      g.group,
      g.items.map((e) => ("path" in e ? e.path : e.kind)),
    ]),
    [
      [undefined, ["/foe", "/scene/place", "/log"]],
      ["Body", ["/hp", "/mood"]],
    ],
  )
  assert.deepEqual(whens({ fiction: [{ id: "a", when: { path: "hp", op: "lt", value: 3 } }, { id: "b" }] }), [
    { path: "hp", op: "lt", value: 3 },
    undefined,
  ])
  assert.deepEqual(whens(null), [])
  const g = { ...timelineNode(1, null, "", ""), heading: "亭" }
  const a = { ...timelineNode(2, 1, "", "go"), changeSummary: { patches: 1, deliveries: 0, theaters: 0 } }
  const s = { ...timelineNode(3, 1, "", "go"), sibling: "swipe" as const }
  const e = { ...timelineNode(4, 1, "", "stay"), sibling: "edit" as const }
  const o = { ...timelineNode(5, 2, "", ""), input: { text: "", note: "slower" } }
  const b = { ...timelineNode(6, 2, "", "go"), input: { text: "go", note: "slower" } }
  const log = L.of({ nodes: [g, a, s, e, o, b], head: NodeId.make(6) })
  assert.equal(fieldChanged(a), true)
  assert.equal(fieldChanged(s), false)
  assert.equal(marked(a), true)
  assert.equal(marked(s), false)
  assert.equal(marked({ ...s, changeSummary: { ...s.changeSummary, deliveries: 1 } }), true)
  // a 小剧场 is drawn on the page, not in the ledger
  assert.equal(marked({ ...s, changeSummary: { ...s.changeSummary, theaters: 1 } }), false)
  assert.deepEqual([g, a, o, b].map(lineOf), ["", "go", "slower", "go"])
  assert.deepEqual([g, a, o, b].map(channelOf), ["greeting", "act", "note", "both"])
  assert.equal(parentOf(log, g), undefined)
  assert.equal(parentOf(log, a), g)
  assert.deepEqual(versions(log, s), { list: [a, s, e], index: 1, varied: true })
  assert.equal(versions(L.of({ nodes: [g, a, s], head: NodeId.make(3) }), a).varied, false)
  const chips = {
    ...s,
    id: NodeId.make(7),
    input: { text: "go", invoke: [ResourceId.make("pack:guide")] },
    invocations: [token("pack:guide")],
  }
  assert.equal(versions(L.of({ nodes: [g, a, chips], head: NodeId.make(7) }), a).varied, true)
  assert.equal(sceneOf(undefined, log, g), "亭")
  assert.equal(sceneOf(undefined, log, a), undefined)
  assert.equal(heading(undefined, g), "亭")
  const same = { ...a, heading: "亭" }
  assert.equal(sceneOf(undefined, L.of({ nodes: [g, same], head: NodeId.make(2) }), same), undefined)
  assert.equal(channelOf({ ...chips, input: { text: "", invoke: [ResourceId.make("pack:guide")] } }), "invoke")
  assert.equal(lineOf({ ...chips, input: { text: "", invoke: [ResourceId.make("pack:guide")] } }), "Title pack:guide")
  const declaredTheaters = [
    {
      id: ProductId.make("next"),
      label: "行动选项",
      surface: "composer" as const,
      schema: { type: "array", items: { type: "string" } },
      on: true,
    },
    { id: ProductId.make("inner"), label: "人物心声", on: false },
    { id: ProductId.make("diary"), label: "日记", on: true, trigger: "demand" as const },
  ]
  const offer = { theaters: declaredTheaters, composerSlot: ProductId.make("next") }
  assert.deepEqual(demandable(offer, { theater: {} }), [{ value: "diary", label: "日记" }])
  assert.deepEqual(demandable(offer, { theater: { diary: "written" } }), [])
  assert.deepEqual(demandable(offer, { theater: { next: ["旧选项"] } }, undefined, undefined, undefined, true), [
    { value: ProductId.make("next"), label: "行动选项" },
    { value: ProductId.make("diary"), label: "日记" },
  ])
  assert.deepEqual(demandable(offer, { theater: {} }, undefined, undefined, new Set([ProductId.make("next")])), [
    { value: ProductId.make("next"), label: "行动选项" },
    { value: ProductId.make("diary"), label: "日记" },
  ])
  // a composer list is offered above the input box, whatever its id; a 小剧场 list is not
  assert.deepEqual(suggestions(offer, { theater: { next: ["走", "留"], diary: "written", inner: ["x"] } }), [
    "走",
    "留",
  ])
  assert.deepEqual(suggestions(undefined, { theater: { next: ["走"] } }), [])
  // two on at once are one slot, the one the layer names: its list alone, and it alone can be asked again there
  const [next, ...others] = declaredTheaters
  const moves = { ...next, id: ProductId.make("moves"), label: "招式" }
  const two = (composerSlot?: ProductId) => ({
    theaters: [moves, next, ...others],
    ...(composerSlot && { composerSlot }),
  })
  const node = { theater: { next: ["走"], moves: ["拔剑"] } }
  assert.deepEqual(suggestions(two(moves.id), node), ["拔剑"])
  assert.deepEqual(suggestions(two(next.id), node), ["走"])
  assert.deepEqual(suggestions(two(moves.id), { theater: { next: ["走"] } }), [])
  assert.deepEqual(suggestions(two(), node), [])
  const asked = (slot: ProductId, consumed?: ReadonlySet<string>) =>
    demandable(two(slot), { theater: {} }, undefined, undefined, consumed, true).map((o) => o.value)
  assert.deepEqual(asked(moves.id), ["moves", "diary"])
  assert.deepEqual(asked(next.id, new Set([moves.id])), ["moves", "next", "diary"])
})

test("a data reading carries nested object and item annotations into its renderer", () => {
  const state = compileState({
    schema: {
      type: "object",
      properties: {
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: { name: { type: "string", "x-label": "姓名" } },
          },
        },
      },
    },
    initial: { rows: [] },
  })
  const item = status(state, { rows: [{ name: "阿青" }] })[0]?.items[0]
  assert.equal(item?.kind, "data")
  if (item?.kind !== "data") throw new Error("rows should be shown as structured data")
  const schema = item.schema
  assert.equal(schema?.type, "array")
  const items = schema?.items as { properties?: Record<string, { "x-label"?: string }> } | undefined
  assert.equal(items?.properties?.name?.["x-label"], "姓名")
})

test("the status shows a field of a nullable object with its own reading, a branch's fields where the state is in it", () => {
  const armory = compileState({
    schema: {
      type: "object",
      properties: {
        boss: {
          anyOf: [
            {
              type: "object",
              properties: { hp: { type: "integer", minimum: 0, maximum: 10, "x-label": "首领体力" } },
              required: ["hp"],
            },
            { type: "null" },
          ],
          "x-group": "敌",
        },
        gear: {
          anyOf: [
            { type: "object", properties: { kind: { const: "sword" }, edge: { type: "string" } }, required: ["kind"] },
            { type: "object", properties: { kind: { const: "bow" }, arrows: { type: "integer" } }, required: ["kind"] },
          ],
        },
      },
    },
    initial: { boss: null, gear: { kind: "sword" } },
  })
  const at = (state: unknown) =>
    status(armory, state).flatMap((g) => g.items.map((e): [string | undefined, Element] => [g.group, e]))
  assert.deepEqual(at({ boss: { hp: 4 }, gear: { kind: "bow", arrows: 3 } }), [
    [undefined, { kind: "steps", path: "/gear/kind", label: "gear.kind", options: ["sword", "bow"], was: 1, now: 1 }],
    [undefined, { kind: "value", path: "/gear/arrows", label: "gear.arrows", was: 3, now: 3 }],
    [
      "敌",
      { kind: "meter", path: "/boss/hp", label: "首领体力", min: 0, max: 10, was: 4, now: 4, cuts: [], scale: false },
    ],
  ])
  assert.deepEqual(
    at({ boss: null, gear: { kind: "sword" } }).map(([, e]) => ("path" in e ? e.path : e.kind)),
    ["/gear/kind", "/gear/edge", "/boss"],
  )
  // a turn that switches the branch shows the field it left and the one it reached, and a boss come into being by its hp
  assert.deepEqual(
    fields(armory, {
      patches: [
        { op: "replace", path: "/gear", value: { kind: "bow", arrows: 3 } },
        { op: "replace", path: "/boss", value: { hp: 9 } },
      ],
      beforeState: { boss: null, gear: { kind: "sword", edge: "keen" } },
      afterState: { boss: { hp: 9 }, gear: { kind: "bow", arrows: 3 } },
    }).map((e) => ("path" in e ? [e.path, "was" in e ? e.was : undefined, "now" in e ? e.now : undefined] : e.kind)),
    [
      ["/boss/hp", undefined, 9],
      ["/gear/kind", 0, 1],
      ["/gear/arrows", undefined, 3],
      ["/gear/edge", "keen", undefined],
    ],
  )
})

test("versions are told apart from the sentence where they differ, not from the opening they share", () => {
  assert.deepEqual(apart(["她笑了。“好啊。”她点头。", "她笑了。“好啊。”她摇头。", "她笑了。“不行。”"]), [
    "…“好啊。”她点头。",
    "…“好啊。”她摇头。",
    "…“不行。”",
  ])
  assert.deepEqual(apart(["她笑了。", "他走了。"]), ["她笑了。", "他走了。"])
  assert.deepEqual(apart(["only"]), ["only"])
})
