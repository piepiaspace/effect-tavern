import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import {
  chooseSwapStart,
  handoffBefore,
  LOW_TARGET_CAP,
  MIN_KEEP_TURNS,
  policyFor,
  PREWARM_CAP,
  resolveWindow,
  SWAP_CEILING_CAP,
  type Policy,
} from "../src/history.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"

function turn(id: number, parent: number | null, extra: Partial<Turn> = {}): Turn {
  return {
    id: NodeId.make(id),
    parent: parent === null ? null : NodeId.make(parent),
    input: { text: "continue" },
    theaters: {},
    deliveries: [],
    read: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: `reply ${id}` }],
    ...extra,
  }
}

test("policyFor derives sweet-spot two-gate caps from contextTokens and disables swap at threshold = 1", () => {
  assert.deepEqual(
    [32000, 128000, 200000, 16000, 8000, undefined].map((w) => policyFor(w).swapCeiling),
    [12000, SWAP_CEILING_CAP, SWAP_CEILING_CAP, 6000, 3000, SWAP_CEILING_CAP],
  )
  assert.deepEqual(policyFor(16000, 0.5), {
    lowTarget: 2000,
    prewarm: 4000,
    swapCeiling: 6000,
    keep: MIN_KEEP_TURNS,
  })
  assert.deepEqual(policyFor(200000), {
    lowTarget: LOW_TARGET_CAP,
    prewarm: PREWARM_CAP,
    swapCeiling: SWAP_CEILING_CAP,
    keep: MIN_KEEP_TURNS,
  })
  assert.equal(policyFor(200000, 0.8).swapCeiling, SWAP_CEILING_CAP)
  assert.equal(policyFor(200000, 1).swapCeiling, Number.POSITIVE_INFINITY)
  const line = Array.from({ length: 10 }, (_, id) => turn(id, id === 0 ? null : id - 1))
  assert.equal(
    chooseSwapStart(line, 0, () => 100000, 0, policyFor(200000, 1)),
    undefined,
  )
})

test("resolveWindow recomputes tokens and hasPrewarmedHandoff against post-swap effectiveStart", () => {
  const p: Policy = { lowTarget: 20, prewarm: 40, swapCeiling: 60, keep: 4 }
  const cost = () => 10
  // 7 turns = 70 tokens > swapCeiling (60); handoff on turn 2 aligns swap to start = 3 (4 turns = 40 tokens)
  const seven = Array.from({ length: 7 }, (_, id) =>
    turn(id, id === 0 ? null : id - 1, id === 2 ? { handoff: "Act one summary." } : {}),
  )
  const w = resolveWindow(seven, cost, 0, p)
  assert.equal(w.swapStart, 3)
  assert.equal(w.start, 3)
  assert.equal(w.tokens, 40, "tokens reflects the post-swap active window [3..6], not pre-swap [0..6]")
  assert.equal(w.hasPrewarmedHandoff, false, "turn 2's handoff is now before effectiveStart, not inside the new window")
  assert.equal(w.summary?.text, "Act one summary.")
})

test("two-gate swap aligns to prewarmed handoff, locks sticky windowStart, and keeps >= keep turns with an assistant anchor", () => {
  const p: Policy = { lowTarget: 20, prewarm: 40, swapCeiling: 60, keep: 4 }
  const cost = () => 10
  // 6 turns = 60 tokens -> at ceiling, no swap yet
  const six = Array.from({ length: 6 }, (_, id) =>
    turn(id, id === 0 ? null : id - 1, id === 2 ? { handoff: "Act one summary prose." } : {}),
  )
  const w6 = resolveWindow(six, cost, 0, p)
  assert.equal(w6.swapStart, undefined)
  assert.equal(w6.start, 0)
  assert.equal(w6.summary, undefined)
  assert.equal(w6.hasPrewarmedHandoff, true)

  // 7th turn pushes to 70 > 60 -> aligns right after turn #2's handoff (start = 3, keeping 4 turns: #3..#6)
  const seven = [...six, turn(6, 5)]
  const w7 = resolveWindow(seven, cost, 0, p)
  assert.equal(w7.swapStart, 3)
  assert.equal(w7.swapNodeId, NodeId.make(3))
  assert.deepEqual(w7.summary, { from: 0, to: 2, text: "Act one summary prose." })

  // Once turn #7 commits windowStart: 3, subsequent turns stay pinned at start = 3 with no re-swap
  const eight = [...seven, turn(7, 6, { windowStart: NodeId.make(3) })]
  const w8 = resolveWindow(eight, cost, 0, p)
  assert.equal(w8.start, 3)
  assert.equal(w8.swapStart, undefined)
  assert.equal(w8.summary?.text, "Act one summary prose.")

  // Without any handoff, handoffBefore never synthesizes fake event-ID summaries
  const bare = Array.from({ length: 8 }, (_, id) =>
    turn(id, id === 0 ? null : id - 1, { record: { patches: [], events: [`flag_${id}`] } }),
  )
  assert.equal(handoffBefore(bare, 4), undefined)
})

test("chooseSwapStart refuses to cut away the last fixed assistant reply anchor", () => {
  const p: Policy = { lowTarget: 10, prewarm: 20, swapCeiling: 30, keep: 2 }
  // Only turn #1 has assistant prose; turns #2..#5 have empty replies
  const line = [
    turn(0, null, { reply: [] }),
    turn(1, 0, { reply: [{ type: "text", text: "anchored prose" }] }),
    turn(2, 1, { reply: [] }),
    turn(3, 2, { reply: [] }),
    turn(4, 3, { reply: [] }),
  ]
  const start = chooseSwapStart(line, 0, () => 15, 0, p)
  assert.equal(start, 1, "cut stops at turn #1 so the retained tail keeps a fixed assistant reply")
})
