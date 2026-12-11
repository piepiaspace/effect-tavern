import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { MAX_EVIDENCE_BYTES, utf8Bytes } from "../src/context-engine/evidence.ts"
import { createMemoryEvidencePort } from "../src/context-engine/memory-port.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import * as Log from "../src/log.ts"

const makeTurn = (id: number, parent: number | null, text: string, prose: string, note?: string): Turn => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  seed: id,
  input: { text, ...(note !== undefined && { note }) },
  deliveries: [],
  read: [],
  end: "end",
  reply: [{ type: "text", text: prose }],
  patches: [],
  events: [],
  theaters: {},
})

const buildTree = () => {
  // Root 0 (greeting) -> 1 (common turn 1) -> 2 (branch A, turn 2) -> 3 (branch A, turn 3)
  //                                        -> 4 (branch B, turn 2, head) -> 5 (branch B, turn 3)
  const nodes: Turn[] = [
    makeTurn(0, null, "", "Fog blankets the harbor at dusk."),
    makeTurn(1, 0, "Inspect the rusty lighter", "You find a brass lighter engraved with a crow."),
    makeTurn(2, 1, "Follow Elena to the pier", "Elena whispers about the smuggler ledger at pier seven."),
    makeTurn(3, 2, "Ask about the crow", "The crow mark belongs to the old dock guild."),
    makeTurn(4, 1, "Stay at the tavern", "The barkeep warns of a crimson seal on the cellar door."),
    makeTurn(5, 4, "Open the cellar", "Inside lies a crimson seal and a brass lighter."),
  ]
  return Log.of<Turn>({ nodes, head: NodeId.make(5) })
}

test("memory StoryEvidencePort strictly isolates search and window by anchorNodeId, never story.head", () => {
  const log = buildTree()
  const port = createMemoryEvidencePort(() => log)

  // Anchored on Branch A (node 3), even though log.head is Branch B (node 5):
  // must see nodes 0..3, must NEVER see branch B's "crimson seal" (nodes 4, 5).
  const noCrossBranch = port.searchHistory({ anchorNodeId: NodeId.make(3), query: "crimson seal" })
  assert.equal(noCrossBranch.hits.length, 0)

  const branchAHits = port.searchHistory({ anchorNodeId: NodeId.make(3), query: "lighter" })
  assert.deepEqual(
    branchAHits.hits.map((h) => ({ nodeId: h.nodeId, turn: h.turn, kind: h.kind })),
    [{ nodeId: NodeId.make(1), turn: 1, kind: "input" }],
  )

  // Anchored on Branch B (node 5): sees both node 5 and shared ancestor node 1, newest first
  const branchBHits = port.searchHistory({ anchorNodeId: NodeId.make(5), query: "lighter" })
  assert.deepEqual(
    branchBHits.hits.map((h) => ({ nodeId: h.nodeId, turn: h.turn })),
    [
      { nodeId: NodeId.make(5), turn: 3 },
      { nodeId: NodeId.make(1), turn: 1 },
    ],
  )

  // readHistoryWindow refuses off-branch aroundNodeId
  const crossWindow = port.readHistoryWindow({
    anchorNodeId: NodeId.make(3),
    aroundNodeId: NodeId.make(4),
    before: 2,
    after: 2,
  })
  assert.equal(crossWindow.turns.length, 0)

  // readHistoryWindow within Branch A returns bounded chronological turns
  const windowA = port.readHistoryWindow({
    anchorNodeId: NodeId.make(3),
    aroundNodeId: NodeId.make(2),
    before: 1,
    after: 1,
  })
  assert.deepEqual(
    windowA.turns.map((t) => ({ nodeId: t.nodeId, turn: t.turn })),
    [
      { nodeId: NodeId.make(1), turn: 1 },
      { nodeId: NodeId.make(2), turn: 2 },
      { nodeId: NodeId.make(3), turn: 3 },
    ],
  )
})

test("memory StoryEvidencePort enforces anchor-bound pagination cursor and <= 32 KiB hard byte cap", () => {
  const nodes: Turn[] = [makeTurn(0, null, "", "Opening")]
  for (let i = 1; i <= 12; i++) {
    nodes.push(makeTurn(i, i - 1, `Turn ${i} lantern`, `Lantern clue #${i}: ${"x".repeat(5000)}`))
  }
  const log = Log.of<Turn>({ nodes, head: NodeId.make(12) })
  const port = createMemoryEvidencePort(() => log)

  // Paginate with limit=3
  const p1 = port.searchHistory({ anchorNodeId: NodeId.make(12), query: "lantern", limit: 3 })
  assert.equal(p1.hits.length, 3)
  assert.equal(p1.truncated, true)
  assert.ok(p1.nextCursor)

  // Cursor bound to anchorNodeId 12 must reject a different anchor
  assert.throws(
    () => port.searchHistory({ anchorNodeId: NodeId.make(11), query: "lantern", cursor: p1.nextCursor }),
    /anchor mismatch/,
  )

  // Next page with matching anchor succeeds
  const p2 = port.searchHistory({ anchorNodeId: NodeId.make(12), query: "lantern", limit: 3, cursor: p1.nextCursor })
  assert.equal(p2.hits.length, 3)
  assert.notEqual(p2.hits[0].nodeId, p1.hits[0].nodeId)

  // Hard 32 KiB byte ceiling even when caller requests more, and center anchor `aroundNodeId` is ALWAYS preserved
  const hugeWin = port.readHistoryWindow({
    anchorNodeId: NodeId.make(12),
    aroundNodeId: NodeId.make(6),
    before: 10,
    after: 10,
    maxBytes: 1024 * 1024,
  })
  assert.equal(hugeWin.truncated, true)
  assert.ok(hugeWin.turns.some((t) => t.nodeId === NodeId.make(6)))
  assert.ok(utf8Bytes(JSON.stringify(hugeWin)) <= MAX_EVIDENCE_BYTES + 256)
})
