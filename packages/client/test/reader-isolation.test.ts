// Reactive isolation regression test for Reader boundary selectors and stable projectReaderStream wrappers:
// appending turn 101 to a 100-turn story wakes only the previous head (100), the new head (101), and the turn
// exiting the 4-turn `recent` window (97), leaving all other historical turns untouched.
import assert from "node:assert/strict"
import { createEffect, createMemo, createRoot, createSignal, flush, mapArray } from "solid-js"
import { test } from "vite-plus/test"
import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import {
  projectReaderStream,
  type ReaderItem,
  type TimelineNode as Node,
} from "@effect-tavern/runtime/src/projection.ts"
import { createKeyedSelector, createKeyedSetSelector, registry } from "../src/atom.ts"
import { path } from "../src/reading-line.ts"
import { type Id, log } from "../src/turn-state.ts"
import { timelineNode } from "./fixtures.ts"

test("appending a turn to a 100-turn story wakes only previous head, new head, and turn exiting 4-turn recent window", () => {
  const initialNodes = Array.from({ length: 100 }, (_, i) =>
    timelineNode(i + 1, i === 0 ? null : i, `Prose ${i + 1}`, `Line ${i + 1}`),
  )
  registry.set(log, L.of({ nodes: initialNodes, head: NodeId.make(100) }))
  flush()

  const wakeCounts = new Map<number, number>()
  const itemRefs = new Map<number, ReaderItem<Node>>()
  let setOpen!: (next: boolean) => void
  let setHeadHasLatest!: (next: boolean) => void

  const stop = createRoot((dispose) => {
    const [open, writeOpen] = createSignal(false)
    const [headHasLatest, writeHeadHasLatest] = createSignal(false)
    setOpen = writeOpen
    setHeadHasLatest = writeHeadHasLatest
    const shown = createMemo(() => path())
    const items = createMemo(() => projectReaderStream(shown()))
    const headNode = () => shown().at(-1)

    const isHead = createKeyedSelector<Id>(() => headNode()?.id ?? null)
    const isLast = createKeyedSelector<Id>(() => (open() ? null : (headNode()?.id ?? null)))
    const isDeferredFooter = createKeyedSelector<Id>(() => (headHasLatest() ? (headNode()?.id ?? null) : null))
    const isRecent = createKeyedSetSelector<Id>(() =>
      shown()
        .slice(-4)
        .map((n) => n.id),
    )

    const rows = mapArray(
      items,
      (item, i) => {
        const rowState = createMemo(() => {
          const current = item()
          const id = current.node.id
          return {
            item: current,
            n: i() + 1,
            head: isHead(id),
            last: isLast(id),
            deferFooter: isDeferredFooter(id),
            recent: isRecent(id),
          }
        })
        createEffect(rowState, (state) => {
          const id = state.item.node.id
          wakeCounts.set(id, (wakeCounts.get(id) ?? 0) + 1)
          itemRefs.set(id, state.item)
        })
        return rowState
      },
      { keyed: (item) => item.node.id },
    )
    createEffect(rows, () => {})

    return dispose
  })

  try {
    flush()
    assert.equal(wakeCounts.size, 100)
    for (let id = 1; id <= 100; id++) {
      assert.equal(wakeCounts.get(id), 1, `initial mount should wake turn ${id} once`)
    }
    const beforeRefs = new Map(itemRefs)

    // Append turn 101
    const turn101 = timelineNode(101, 100, "Prose 101", "Line 101")
    registry.set(log, L.of({ nodes: [...initialNodes, turn101], head: turn101.id }))
    flush()

    const woken: number[] = []
    for (let id = 1; id <= 101; id++) {
      const count = wakeCounts.get(id) ?? 0
      if (id === 101 ? count > 0 : count > 1) woken.push(id)
    }

    assert.deepEqual(
      woken,
      [97, 100, 101],
      "only turn 97 (exiting 4-turn recent window), turn 100 (previous head), and turn 101 (new head) should wake",
    )
    for (let id = 1; id <= 100; id++) {
      assert.strictEqual(itemRefs.get(id), beforeRefs.get(id), `turn ${id} must keep identical ReaderItem reference`)
    }

    // Toggling open or headHasLatest wakes only the head turn (101)
    const beforeToggle = new Map(wakeCounts)
    setOpen(true)
    flush()
    setHeadHasLatest(true)
    flush()
    const wokenByFlags: number[] = []
    for (let id = 1; id <= 101; id++) {
      if ((wakeCounts.get(id) ?? 0) > (beforeToggle.get(id) ?? 0)) wokenByFlags.push(id)
    }
    assert.deepEqual(wokenByFlags, [101], "toggling open and headHasLatest must wake only the head turn")
  } finally {
    stop()
    registry.set(log, L.of<Node>())
    flush()
  }
})
