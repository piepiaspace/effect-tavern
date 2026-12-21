import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { stageView } from "../src/context-engine/stage-view.ts"
import { historyOf } from "../src/capabilities/engine.ts"
import { NodeId } from "../src/ids.ts"
import { contextLookup, resourcesAt } from "../src/context.ts"
import { makeLore } from "../src/lore.ts"
import { compileState } from "../src/state.ts"

test("history, recent scenes and diffs share the same branch ceiling", () => {
  const { path, evidence } = historyOf([
    { id: 3, prose: "Dock at dawn." },
    { id: 6, prose: "Dock at dusk." },
    { id: 8, prose: "Dock at midnight." },
  ])
  const compiled = compileState({
    schema: { type: "object", properties: { open: { type: "boolean" }, secret: { type: "string", "x-hidden": true } } },
    initial: { open: false, secret: "hidden" },
  })
  const { history, state } = stageView({
    anchorPath: path,
    anchorNodeId: path[1].id,
    activeWindowIds: new Set([path[1].id]),
    evidence,
    compiled,
    state: { open: true, secret: "changed" },
  })
  assert.deepEqual(
    history!.search("dock", { outsideWindowOnly: true }).hits.map((h) => h.nodeId),
    [3],
  )
  assert.deepEqual(
    history!.recent().map((t) => t.nodeId),
    [3, 6],
  )
  assert.equal(history!.read([NodeId.make(6)])[0].prose, "Dock at dusk.")
  for (const id of [4, 8]) {
    assert.throws(() => history!.read([NodeId.make(id)]), /not on this branch/)
    assert.throws(() => state!.diff(id), /not on this branch/)
  }
  assert.deepEqual(state!.current(), { open: true })
  assert.deepEqual(state!.diff(null), [{ op: "replace", path: "/open", value: true }])
})

test("a lookup's exclusions and deliveries stay local, with no new authority during a probe", () => {
  const resources = resourcesAt({
    lore: makeLore([
      { id: "door", layers: ["Knock.", "Open."], unlock: () => 1 },
      { id: "chart", layers: ["Map."], unlock: () => 1 },
    ]),
    state: {},
    seen: [],
    packs: [],
  })
  const lookup = contextLookup(resources, [])
  lookup.close(["card:chart"])
  const view = stageView({ lookup }).lore!
  assert.equal(view.peek(["card:chart"]).ok, false)
  assert.deepEqual(view.peek(["card:door"]), { ok: true, value: { "card:door": "Knock." } })
  assert.deepEqual(lookup.disclosures, [])
  lookup.read(["card:door"])
  assert.deepEqual(
    view.units().map((u) => u.resourceId),
    ["card:door"],
  )
  assert.deepEqual(view.peek(["card:door"]), { ok: true, value: { "card:door": "Knock." } })
  assert.equal(stageView({ lookup: contextLookup(resources, []) }).lore!.peek(["card:chart"]).ok, true)
})
