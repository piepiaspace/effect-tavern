import assert from "node:assert/strict"
import { describe, it } from "vite-plus/test"
import { foldHistory, historyDelta, historyWindow, readerLine } from "../src/frontend/history.ts"
import type { CommittedTurnView } from "../src/frontend/protocol.ts"
import type { TimelineNode } from "../src/projection.ts"

const node = (id: number, parent: number | null, prose: string, proseStatus = "generated"): TimelineNode =>
  ({ id, parent, input: { text: "" }, invocations: [], prose, theater: {}, proseStatus }) as unknown as TimelineNode
const line = (...nodes: TimelineNode[]) => readerLine(nodes).line

describe("a view's history", () => {
  const a = node(0, null, "a")
  const b = node(1, 0, "b")
  const c = node(2, 1, "c")
  const held = line(a, b)

  it("reads the line at its floors, and a pending head as the draft's, never the line's", () => {
    assert.deepEqual(
      line(a, b, c).map((e) => [e.id, e.parentId, e.number]),
      [
        [0, null, 1],
        [1, 0, 2],
        [2, 1, 3],
      ],
    )
    const r = readerLine([a, b, node(2, 1, "", "pending")])
    assert.deepEqual([r.line.map((e) => e.id), r.pending?.id], [[0, 1], 2])
  })

  it("cuts the first snapshot's window from the end of the line", () => {
    assert.deepEqual(
      historyWindow(line(a, b, c), 2).map((e) => e.id),
      [1, 2],
    )
    assert.deepEqual(
      historyWindow(line(a, b, c), "all").map((e) => e.id),
      [0, 1, 2],
    )
  })

  const fold = (from: readonly CommittedTurnView[], to: readonly CommittedTurnView[]) => {
    const d = historyDelta(from, to, "r.1", "r.2")
    assert.ok(d)
    assert.deepEqual(foldHistory(from, d), to)
    return d
  }
  it("says a turn added, a turn amended in place, a turn swiped, as what changed alone", () => {
    assert.deepEqual(fold(held, line(a, b, c)), {
      from: "r.1",
      to: "r.2",
      dropped: [],
      amended: [],
      added: line(a, b, c).slice(2),
    })
    const amended = line(a, node(1, 0, "b again"))
    assert.deepEqual(
      fold(held, amended).amended.map((e) => e.prose),
      ["b again"],
    )
    const swiped = line(a, node(3, 0, "b'"))
    assert.deepEqual([fold(held, swiped).dropped, fold(held, swiped).added.map((e) => e.id)], [[1], [3]])
    // a window that holds the line's tail alone keeps it by the same delta
    fold(historyWindow(line(a, b), 1), line(a, b, c).slice(1))
  })

  it("asks for a resync when what the view holds cannot say it: another thread, or nothing held", () => {
    assert.equal(historyDelta(line(b), line(node(5, null, "x")), "r.1", "r.2"), undefined)
    assert.equal(historyDelta([], line(a), "r.1", "r.2"), undefined)
    assert.deepEqual(historyDelta([], [], "r.1", "r.2"), {
      from: "r.1",
      to: "r.2",
      dropped: [],
      amended: [],
      added: [],
    })
  })
})
