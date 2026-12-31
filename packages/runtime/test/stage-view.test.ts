import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { createOffstageHost } from "../src/context-engine/host.ts"
import { publicMaterial } from "../src/context-engine/public-view.ts"
import { stageTools } from "../src/stage-tools/index.ts"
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

test("a lookup's candidate scope and deliveries stay local, with no new authority during a probe", () => {
  const resources = resourcesAt({
    lore: makeLore([
      { id: "door", layers: ["Knock.", "Open."], unlock: () => 1 },
      { id: "chart", layers: ["Map."], unlock: () => 1 },
    ]),
    state: {},
    seen: [],
    packs: [],
  })
  const lookup = contextLookup(resources, [], new Set(["card:door"]))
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

test("a theater's search, read, recent and window all stop at the passage boundary", async () => {
  const { path, evidence } = historyOf([
    { id: 3, prose: "Dock at dawn." },
    { id: 6, prose: "Dock at dusk." },
    { id: 8, prose: "Dock at noon." },
    { id: 9, prose: "Dock at midnight." },
  ])
  const turns = path.map((t) => (t.id === 8 ? { ...t, boundary: "chapter" as const } : t))
  const view = stageView(publicMaterial({ anchorPath: turns, evidence }, {}))
  const capabilities = new Set(["history"] as const)
  const host = createOffstageHost({ view, capabilities }).tools
  const call = async (name: string, ...args: unknown[]) => {
    const tool = host[name]
    assert.ok(typeof tool === "function")
    return JSON.stringify(await tool(args as never, new AbortController().signal))
  }
  const seen = {
    search: await call("history.search", "dock"),
    page: await call("history.search", "dock", { limit: 3 }),
    recent: await call("history.recent", 10),
    window: await call("history.window", 8, { before: 5, after: 5 }),
    read: JSON.stringify(view.history!.read([NodeId.make(8), NodeId.make(9)])),
  }
  for (const [name, text] of Object.entries(seen)) {
    assert.match(text, /noon[\s\S]*midnight|midnight[\s\S]*noon/, name)
    assert.doesNotMatch(text, /dawn|dusk/, name)
  }
  assert.doesNotMatch(seen.page, /nextCursor/)
  assert.throws(() => view.history!.read([NodeId.make(6)]), /not on this branch/)
  await assert.rejects(call("history.window", 6), /not on this branch/)
  assert.deepEqual(view.history!.windowInfo(), { totalTurns: 2, activeFromNodeId: null, outsideTurnCount: 2 })
  assert.deepEqual(Object.keys(stageTools("theater", view, capabilities)).sort(), ["history_read", "history_search"])
  assert.equal(stageView(publicMaterial({ anchorPath: turns, evidence }, { boundary: "chapter" })).history, undefined)
})
