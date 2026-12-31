import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { assemble, prepareCard } from "../src/assembly.ts"
import { windowBudget } from "../src/budget.ts"
import { theaterCall } from "../src/capabilities/theater.ts"
import { turnTokens } from "../src/chat-request.ts"
import type { ChatTurn } from "../src/chat.ts"
import type { State as Paths } from "../src/cond.ts"
import { contextLookup, resourcesAt } from "../src/context.ts"
import { countOccurrences } from "../src/context-search.ts"
import { stageView, tailModelTranscript } from "../src/context-engine/stage-view.ts"
import { transcriptEpoch } from "../src/epoch.ts"
import { derivedFor, makeTurnMemoCore } from "../src/derived.ts"
import { NodeId, ProductId } from "../src/ids.ts"
import type { Turn as TurnOf } from "../src/journal.ts"
import * as Log from "../src/log.ts"
import { makeLore, type Disclosure, type Entry } from "../src/lore.ts"
import { indexMedia, projectNodeMedia } from "../src/media.ts"
import { projectModelTranscript } from "../src/projection.ts"
import { compileState, recordOutputSchema } from "../src/state.ts"
import { compileTheaterSchema, type Catalog, type Theater } from "../src/theater.ts"
import { full } from "./cards/index.ts"

test("log adjacency index preserves ascending ID order, subtree semantics, mutation safety, and O(N) build", () => {
  type Item = Log.Noded & { label: string }
  // Out-of-order snapshot where older sibling (1) has a deeper/newer descendant (4) than younger sibling (2)
  const nodes: Item[] = [
    { id: NodeId.make(4), parent: NodeId.make(1), label: "n4" },
    { id: NodeId.make(2), parent: NodeId.make(0), label: "n2" },
    { id: NodeId.make(5), parent: NodeId.make(2), label: "n5" },
    { id: NodeId.make(1), parent: NodeId.make(0), label: "n1" },
    { id: NodeId.make(3), parent: NodeId.make(1), label: "n3" },
    { id: NodeId.make(0), parent: null, label: "root" },
  ]
  const log = Log.of({ nodes, head: NodeId.make(5) })

  assert.deepEqual(
    Log.children(log, null).map((n) => n.id),
    [0],
  )
  const kids0 = Log.children(log, NodeId.make(0))
  assert.deepEqual(
    kids0.map((n) => n.id),
    [1, 2],
  )
  // Mutating returned array must not corrupt the cached adjacency index
  kids0.push({ id: NodeId.make(99), parent: NodeId.make(0), label: "bogus" })
  assert.deepEqual(
    Log.children(log, NodeId.make(0)).map((n) => n.id),
    [1, 2],
  )

  assert.deepEqual(Log.descendants(log, NodeId.make(0)), [1, 2, 3, 4, 5])
  assert.deepEqual(Log.descendants(log, NodeId.make(1)), [3, 4])
  assert.deepEqual(Log.descendants(log, NodeId.make(4)), [])
  assert.equal(Log.below(log, NodeId.make(0)), 5)
  assert.equal(Log.below(log, NodeId.make(1)), 2)
  assert.equal(Log.below(log, NodeId.make(4)), 0)
  assert.equal(Log.leaf(log, NodeId.make(0)), 5)
  assert.equal(Log.leaf(log, NodeId.make(1)), 4)
  assert.equal(Log.leaf(log, NodeId.make(4)), 4)

  // Drop subtree under 1 (nodes 1, 3, 4) -> original log stays immutable
  const [droppedLog, change] = Log.drop(log, NodeId.make(1))
  assert.deepEqual(change.dropped, [1, 3, 4])
  assert.deepEqual(
    Log.children(droppedLog, NodeId.make(0)).map((n) => n.id),
    [2],
  )
  assert.deepEqual(
    Log.children(log, NodeId.make(0)).map((n) => n.id),
    [1, 2],
  )

  // Structural O(N) check: 1,000 queries on a 1,000-node tree scan log.nodes.values() ONLY ONCE
  const bigNodes: Item[] = []
  for (let i = 0; i < 1000; i++) {
    bigNodes.push({
      id: NodeId.make(i),
      parent: i === 0 ? null : NodeId.make(Math.floor((i - 1) / 2)),
      label: `n${i}`,
    })
  }
  const bigLog = Log.of({ nodes: bigNodes, head: NodeId.make(999) })
  let valueScans = 0
  const origValues = bigLog.nodes.values.bind(bigLog.nodes)
  ;(bigLog.nodes as Map<Log.Id, Item>).values = () => {
    valueScans++
    return origValues()
  }
  for (let i = 0; i < 1000; i++) {
    Log.children(bigLog, NodeId.make(i))
    Log.below(bigLog, NodeId.make(i))
    Log.leaf(bigLog, NodeId.make(i))
  }
  assert.equal(valueScans, 1)
})

test("log children index updates incrementally across interleaved writes without rescanning nodes.values()", () => {
  type Item = Log.Noded & { label: string }
  const initNodes: Item[] = []
  for (let i = 0; i < 200; i++) {
    initNodes.push({
      id: NodeId.make(i),
      parent: i === 0 ? null : NodeId.make(Math.floor((i - 1) / 2)),
      label: `n${i}`,
    })
  }

  let valueScans = 0
  const instrument = (log: Log.Log<Item>): Log.Log<Item> => {
    const map = log.nodes as Map<Log.Id, Item>
    const origValues = map.values.bind(map)
    map.values = () => {
      valueScans++
      return origValues()
    }
    return log
  }

  // Write-only bursts without any prior read pay zero index build cost.
  let writeOnly = instrument(Log.of({ nodes: initNodes, head: NodeId.make(199) }))
  for (let i = 0; i < 10; i++) {
    ;[writeOnly] = Log.add(writeOnly, { parent: NodeId.make(i), label: `wo${i}` })
    instrument(writeOnly)
  }
  assert.equal(valueScans, 0)
  // First read builds the index once.
  Log.children(writeOnly, NodeId.make(0))
  assert.equal(valueScans, 1)

  // Interleaved add, addWith, amend, replace, drop, and >64 distinct parent updates trigger zero extra scans.
  valueScans = 0
  let log = instrument(Log.of({ nodes: initNodes, head: NodeId.make(199) }))
  Log.children(log, NodeId.make(0))
  assert.equal(valueScans, 1)

  const checkRead = (cur: Log.Log<Item>, parent: Log.Id | null, probe: Log.Id) => {
    Log.children(cur, parent)
    Log.descendants(cur, probe)
    Log.below(cur, probe)
    Log.leaf(cur, probe)
  }

  // Interleave >70 distinct parents to cross the 64-entry compaction threshold.
  for (let i = 0; i < 72; i++) {
    const parent = NodeId.make(i)
    ;[log] = Log.add(log, { parent, label: `added-${i}` })
    instrument(log)
    checkRead(log, parent, parent)
  }

  // addWith (adds new node + replaces existing node atomically)
  const existing1 = Log.get(log, NodeId.make(1))
  ;[log] = Log.addWith(log, { parent: NodeId.make(1), label: "with-new" }, [{ ...existing1, label: "with-replaced" }])
  instrument(log)
  checkRead(log, NodeId.make(1), NodeId.make(0))

  // amend
  ;[log] = Log.amend(log, NodeId.make(2), { label: "amended-2" })
  instrument(log)
  checkRead(log, NodeId.make(0), NodeId.make(0))

  // replace
  const existing3 = Log.get(log, NodeId.make(3))
  ;[log] = Log.replace(log, { ...existing3, label: "replaced-3" })
  instrument(log)
  checkRead(log, NodeId.make(1), NodeId.make(1))

  // drop
  ;[log] = Log.drop(log, NodeId.make(4))
  instrument(log)
  checkRead(log, NodeId.make(1), NodeId.make(0))

  // Still only the single initial build scan.
  assert.equal(valueScans, 1)
})

test("resourcesAt matches I.current parity and scans seen disclosures in O(L + D)", () => {
  const entries: Entry<Paths, readonly string[]>[] = Array.from({ length: 120 }, (_, i) => ({
    id: `entry-${i}`,
    title: `Title ${i}`,
    layers: [`L1-${i}`, `L2-${i}`, `L3-${i}`],
    unlock: (s) => (i % 3 === 0 ? Math.min(2, (s.state as Record<string, number> | undefined)?.level ?? 0) : 0),
    sections: i % 4 === 0 ? [{ id: "sec", title: "Sec", text: `Section ${i}` }] : undefined,
  }))
  const lore = makeLore<Paths, readonly string[]>(entries)
  const rawSeen: Disclosure[] = Array.from({ length: 200 }, (_, j) => ({
    id: `entry-${j % 60}`,
    layer: (j % 4) + 1, // includes layer 4 > layers.length to test truncation parity
  }))
  const state: Paths = { state: { level: 2 } }

  // Parity check against I.current
  const res = resourcesAt({ lore, state, seen: rawSeen, packs: [] })
  const expectedIds: string[] = []
  for (const e of lore.entries) {
    const depth = lore.current(e, state, rawSeen)
    if (depth > 0) {
      expectedIds.push(`card:${e.id}`)
      if (e.sections?.length) expectedIds.push(`card:${e.id}#sec`)
      const found = res.find((r) => r.resourceId === `card:${e.id}`)
      assert.ok(found)
      assert.equal(found.disclosures.length, depth)
    }
  }
  assert.deepEqual(
    res.map((r) => r.resourceId),
    expectedIds,
  )

  // Structural O(L + D) check: iterating `seen` touches elements D times, never L * D
  let seenReads = 0
  const countedSeen = new Proxy(rawSeen, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) seenReads++
      return Reflect.get(target, prop, receiver)
    },
  })
  resourcesAt({ lore, state, seen: countedSeen, packs: [] })
  assert.equal(seenReads, rawSeen.length)
})

test("contextLookup incremental searchIndex updates match fresh lookup after read() and close()", () => {
  assert.equal(countOccurrences("aaaa", "aa"), 2)
  assert.equal(countOccurrences("alpha beta alpha", "alpha"), 2)
  assert.equal(countOccurrences("abc", ""), 0)

  const lore = makeLore<Paths, readonly string[]>([
    {
      id: "harbor",
      title: "Star Harbor",
      layers: ["Star Harbor docks and smuggling routes."],
      sections: [
        { id: "dock", title: "North Dock", text: "Smuggling crates arrive at midnight." },
        { id: "tavern", title: "Salt Tavern", text: "Sailors trade harbor rumors." },
      ],
      unlock: () => 1,
    },
    {
      id: "citadel",
      title: "Glass Citadel",
      layers: ["Citadel watchtowers overlook the harbor."],
      unlock: () => 1,
    },
  ])
  const resources = resourcesAt({ lore, state: { state: {} }, seen: [], packs: [] })
  const lookup = contextLookup(resources, [])

  // Build searchIndex first
  assert.equal(lookup.search("harbor").matched, 2)

  // Read parent face of harbor (it still has 2 unread sections -> stays resident in searchIndex)
  assert.equal(lookup.read(["card:harbor"]).ok, true)
  assert.deepEqual(lookup.search("smuggling"), contextLookup(resources, [...lookup.delivered]).search("smuggling"))
  assert.deepEqual(lookup.search("harbor"), contextLookup(resources, [...lookup.delivered]).search("harbor"))

  // Read one section -> other section still searchable
  assert.equal(lookup.read(["card:harbor#dock"]).ok, true)
  assert.deepEqual(lookup.search("smuggling"), contextLookup(resources, [...lookup.delivered]).search("smuggling"))
  assert.deepEqual(lookup.search("rumors"), contextLookup(resources, [...lookup.delivered]).search("rumors"))

  // Read last section -> harbor leaves searchIndex completely
  assert.equal(lookup.read(["card:harbor#tavern"]).ok, true)
  assert.deepEqual(lookup.search("harbor"), contextLookup(resources, [...lookup.delivered]).search("harbor"))

  // Reading the last entry empties the search index.
  assert.equal(lookup.read(["card:citadel"]).ok, true)
  assert.deepEqual(lookup.search("harbor"), { hits: [], matched: 0, truncated: false })
})

test("stageView reuses derived settleTurn, matches full replay, and tailModelTranscript matches slice(-limit)", () => {
  const compiled = compileState({
    schema: {
      type: "object",
      properties: {
        hp: { type: "number" },
        secret: { type: "string", "x-hidden": true },
      },
      required: ["hp", "secret"],
      additionalProperties: false,
    },
    initial: { hp: 10, secret: "s0" },
  })
  const mkTurn = (id: number, parent: number | null, patch: Partial<TurnOf> = {}): TurnOf => ({
    id: NodeId.make(id),
    parent: parent === null ? null : NodeId.make(parent),
    input: { text: `turn ${id}` },
    read: [],
    deliveries: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: `scene ${id}` }],
    theaters: {},
    ...patch,
  })
  const path: TurnOf[] = [
    mkTurn(0, null, { record: { patches: [{ op: "replace", path: "/hp", value: 8 }], events: [] } }),
    mkTurn(1, 0, {
      record: {
        patches: [
          { op: "replace", path: "/hp", value: 6 },
          { op: "replace", path: "/secret", value: "s1" },
        ],
        events: [],
      },
    }),
    mkTurn(2, 1, {
      record: { patches: [{ op: "replace", path: "/secret", value: "s2" }], events: [] },
    }),
    mkTurn(3, 2, {
      record: { patches: [{ op: "replace", path: "/hp", value: 4 }], events: [] },
    }),
  ]

  let settleCalls = 0
  const baseCard = { ...full, state: compiled.spec }
  const A = assemble(prepareCard(baseCard, 0), {})
  const D = derivedFor(makeTurnMemoCore(), A, () => ({ ...windowBudget(), ceiling: 1000, stride: 1 }))
  const uncommittedState = { hp: 2, secret: "uncommitted" }
  const spySettle = (prev: Parameters<typeof D.settleTurn>[0], t: TurnOf) => {
    settleCalls++
    return D.settleTurn(prev, t)
  }

  const fastView = stageView({
    anchorPath: path,
    anchorNodeId: NodeId.make(2),
    state: uncommittedState,
    compiled: A.prepared.state,
    settleTurn: spySettle,
  })
  const replayView = stageView({
    anchorPath: path,
    anchorNodeId: NodeId.make(2),
    state: uncommittedState,
    compiled: A.prepared.state,
  })

  // Exact parity for null, omitted, and specific node IDs (hidden field changes excluded)
  assert.deepEqual(fastView.state!.diff(null), replayView.state!.diff(null))
  assert.deepEqual(fastView.state!.diff(), replayView.state!.diff())
  assert.deepEqual(fastView.state!.diff(NodeId.make(0)), replayView.state!.diff(NodeId.make(0)))
  assert.deepEqual(fastView.state!.diff(NodeId.make(1)), replayView.state!.diff(NodeId.make(1)))
  assert.deepEqual(fastView.state!.diff(NodeId.make(2)), replayView.state!.diff(NodeId.make(2)))
  // Only turns 0..2 were settled once total across all 5 diff calls
  assert.equal(settleCalls, 3)

  // tailModelTranscript differential parity across boundary, silent steps, fragments, and after-amendments
  const richPath: TurnOf[] = [
    mkTurn(0, null, { reply: [{ type: "text", text: "before boundary" }] }),
    mkTurn(1, 0, { boundary: "chapter", reply: [], facts: "opened chapter" }),
    mkTurn(2, 1, { reply: [], input: { text: "" } }),
    mkTurn(3, 2, {
      reply: [{ type: "text", text: "scene A" }],
      amendments: [{ kind: "act", seed: 1, type: "move", patches: [], events: [], narrative: ["after A"] }],
    }),
    mkTurn(4, 3, { reply: [], input: { text: "" } }),
    mkTurn(5, 4, { reply: [], pre: { patches: [], events: [], narrative: ["world moved"] } }),
    mkTurn(6, 5, { reply: [], input: { text: "" } }),
    mkTurn(7, 6, { reply: [{ type: "text", text: "scene B" }] }),
    mkTurn(8, 7, { reply: [], facts: "epilogue note" }),
  ]
  const fullProjected = projectModelTranscript(richPath)
  for (let limit = 1; limit <= fullProjected.length + 2; limit++) {
    assert.deepEqual(tailModelTranscript(transcriptEpoch(richPath), limit), fullProjected.slice(-limit))
  }
  for (let end = 1; end <= richPath.length; end++) {
    const prefix = richPath.slice(0, end)
    const exp = projectModelTranscript(prefix)
    for (const limit of [1, 2, 3, 5]) {
      assert.deepEqual(tailModelTranscript(transcriptEpoch(prefix), limit), exp.slice(-limit))
    }
  }
})

test("turnTokens WeakMap caches per ChatTurn object", () => {
  let stepReads = 0
  const steps: ChatTurn["steps"] = [{ parts: [{ type: "text", text: "Hello 世界" }] }]
  const turn: ChatTurn = {
    id: NodeId.make(0),
    parent: null,
    status: "generated",
    input: { text: "Ask something" },
    get steps() {
      stepReads++
      return steps
    },
  }
  const first = turnTokens(turn)
  const second = turnTokens(turn)
  assert.equal(first, second)
  assert.ok(first > 0)
  assert.equal(stepReads, 1)
})

test("lifecycle caches for visibleState, recordOutputSchema, compileTheaterSchema, and mediaIndex stay fresh", () => {
  const compiled = compileState({
    schema: {
      type: "object",
      properties: {
        mood: { type: "string", "x-catalog": "moods" },
        secret: { type: "number", "x-hidden": true },
      },
      required: ["mood", "secret"],
      additionalProperties: false,
    },
    initial: { mood: "calm", secret: 1 },
  })
  const s = { mood: "calm", secret: 1 }
  assert.equal(compiled.visibleState(s), compiled.visibleState(s))

  const catalogs: Catalog[] = [
    {
      id: "moods",
      items: [{ id: "calm" }, { id: "tense", when: { path: "state.secret", op: "gte", value: 2 } }],
    },
  ]
  const closedGate = (when: unknown) =>
    Boolean((when as { value?: number })?.value && 1 >= (when as { value: number }).value)
  const openGate = () => true
  const recA1 = recordOutputSchema(compiled, catalogs, closedGate)
  const recA2 = recordOutputSchema(compiled, catalogs, closedGate)
  const recB = recordOutputSchema(compiled, catalogs, openGate)
  assert.equal(recA1, recA2)
  assert.notEqual(recA1, recB)

  const theater: Theater = {
    id: ProductId.make("art"),
    text: "Pick art",
    inputPhase: "postState",
    schema: { type: "object", properties: { id: { type: "string", "x-catalog": "moods" } }, required: ["id"] },
  }
  const thA1 = compileTheaterSchema(theater, catalogs, { state: { secret: 1 } })
  const thA2 = compileTheaterSchema(theater, catalogs, { state: { secret: 1 } })
  const thB = compileTheaterSchema(theater, catalogs, { state: { secret: 2 } })
  assert.equal(thA1, thA2)
  assert.notEqual(thA1, thB)

  const call1 = theaterCall({
    theater,
    scene: { kind: "facts", facts: "ok" },
    mode: "demand",
    context: { state: { secret: 1 } },
    catalogs,
  })
  const call2 = theaterCall({
    theater,
    scene: { kind: "facts", facts: "ok" },
    mode: "demand",
    context: { state: { secret: 1 } },
    catalogs,
  })
  assert.equal(call1.schema, call2.schema)

  const media = {
    illustrations: [{ theater: "art" }],
    portraits: [{ id: "hero", catalog: "moods" }],
  }
  const args = {
    media,
    theaters: [theater],
    catalogs,
    turnTheaters: { art: [{ id: "calm", afterParagraph: 1 }] },
    state: { secret: 2 },
    events: [] as readonly string[],
    context: () => ({ state: { secret: 2 } }),
  }
  assert.deepEqual(projectNodeMedia({ ...args, index: indexMedia([theater], catalogs) }), projectNodeMedia(args))
})
