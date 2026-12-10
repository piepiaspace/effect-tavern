import { test } from "vite-plus/test"
import { NodeId } from "../src/ids.ts"
import assert from "node:assert/strict"
import { folded, makeSummaries, policyFor } from "../src/history.ts"
import type { Turn } from "../src/journal.ts"

function turn(id: number, parent: number | null, note: string): Turn {
  return {
    id: NodeId.make(id),
    parent: parent === null ? null : NodeId.make(parent),
    input: { text: "continue" },
    theaters: {},
    patches: [],
    events: note ? [note] : [],
    deliveries: [],
    read: [],
    end: "end",
    reply: [],
  }
}

// An amendment keeps the turn id. Both branches must see the events from the prefix they pass in.
const summaries = makeSummaries()
const root = turn(0, null, "The door is shut.")
const child = turn(1, 0, "Li finds a key.")
const tail = turn(2, 1, "Li waits.")
const amended = { ...root, events: ["The door is open."] }
test("a compressed range uses the amended node", () => {
  assert.deepEqual(summaries.compress([root, child, tail], 1), {
    from: 0,
    to: 1,
    text: "Summary: The door is shut. Li finds a key.",
  })
  assert.equal(summaries.compress([amended, child, tail], 1)?.text, "Summary: The door is open. Li finds a key.")
  assert.equal(summaries.compress([root, child, tail], 1)?.text, "Summary: The door is shut. Li finds a key.")
})

// The fold boundary (§18.4): the fewest leading turns, in blocks, that leave the tail within the token budget, never
// fewer than `keep` turns in the tail. Growing a path never moves it back, so the summary is stable between moves.
test("The fold boundary (§18.4): the fewest leading turns, in blocks, that leave the tail within the token budget", () => {
  const line = Array.from({ length: 40 }, (_, id) => turn(id, id === 0 ? null : id - 1, ""))
  const along = (cost: (t: Turn) => number, p = { budget: 10, keep: 2, block: 2 }) =>
    line.map((_, i) => folded(line.slice(0, i + 1), cost, p))
  assert.deepEqual(along(() => 3).slice(0, 12), [0, 0, 0, 2, 2, 4, 4, 6, 6, 8, 8, 10]) // three turns fit
  assert.ok(along(() => 0.2).every((n) => n === 0)) // under budget: never folds
  assert.deepEqual(along(() => 100).slice(0, 6), [0, 0, 0, 2, 2, 4]) // over budget: the tail is `keep`, in blocks
  const costs = line.map((_, i) => (i * 7919) % 13) // uneven turns
  for (const block of [1, 2, 3]) {
    const ns = along((t) => costs[t.id], { budget: 20, keep: 2, block })
    ns.forEach((n, i) => assert.ok(n % block === 0 && i + 1 - n >= Math.min(2, i + 1) && n >= (ns[i - 1] ?? 0)))
  }
})

test("The fold budget off the narrate model's window: threshold of it less the head-and-reply reserve", () => {
  // The fold budget off the narrate model's window: threshold of it less the head-and-reply reserve;
  // unknown window defaults to 1M (1048576), threshold = 1 disables folding (Infinity).
  assert.deepEqual(
    [32000, 128000, 200000, 16000, 8000, undefined].map((w) => policyFor(w).budget),
    [8000, 56000, 92000, 0, 0, 516288],
  )
  assert.equal(policyFor(200000, 0.8).budget, 152000)
  assert.equal(policyFor(200000, 1).budget, Number.POSITIVE_INFINITY)
  assert.equal(
    folded(
      Array.from({ length: 10 }, (_, id) => ({ id }) as never),
      () => 100000,
      policyFor(200000, 1),
    ),
    0,
  )
})
