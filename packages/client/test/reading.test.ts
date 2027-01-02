import { test } from "vite-plus/test"
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { draft, log } from "../src/turn-state.ts"
import { opening } from "../src/turn.ts"
import { settle } from "../src/story-events.ts"
import { card } from "../src/card-view.ts"
import { registry } from "../src/atom.ts"
import { stories } from "../src/library.ts"
import {
  cancelRevise,
  emptyDraft,
  composition,
  queued,
  revise,
  revising,
  takeOff,
  updateComposition,
  withdraw,
} from "../src/composition.ts"
import { makeCardView, timelineNode, token } from "./fixtures.ts"
// The Reading (src/reading.ts) on a faked wire: a story left keeps its boxes and invoke in a record and gets them back,
// while its log is read again every time (open, nodes, attach); the same story again asks nothing; a ninth record
// drops the oldest; a deactivate with nothing in the slots is harmless; no story names none: slots and log empty, `current` null.
import * as L from "@effect-tavern/runtime/src/log.ts"
import assert from "node:assert/strict"
import { createReading } from "../src/reading.ts"

const opened: number[] = []
let nodes = 0
const seen: string[] = []
let attached = 0
let abandoned = 0
const reading = createReading({
  openStory: async (id) => (opened.push(id), { current: id, stories: [] }),
  readNodes: async () => {
    nodes++
    seen.push(registry.get(composition).text) // what the composer holds while the story is read
    return () => registry.set(log, L.of({ nodes: [], head: null }))
  },
  readCard: async () => () => registry.set(card, makeCardView({ id: CardId.make("c") })),
  attach: () => {
    attached++
  },
  abandon: () => {
    abandoned++
  },
})
const line = (text: string) => ({ ...emptyDraft(), text })

test("a story keeps its own line when another opens", async () => {
  reading.deactivate() // nothing in the slots: harmless
  await reading.activate(StoryId.make(1))
  assert.equal(registry.get(stories)?.current, 1)
  updateComposition({ text: "半句", note: "旁注", noteOpen: true })
  updateComposition({ invocations: ["pack:clue"].map(token) })
  await reading.activate(StoryId.make(2))
  assert.deepEqual(registry.get(composition), line("")) // B starts empty: A's line does not leak
  await reading.activate(StoryId.make(1))
  assert.deepEqual(registry.get(composition), {
    text: "半句",
    note: "旁注",
    noteOpen: true,
    invocations: [token("pack:clue")],
    attachments: [],
  })
  assert.deepEqual([nodes, attached, opened.filter((id) => id === 1).length], [3, 3, 2])
  assert.equal(registry.get(stories)?.current, 1)
})

test("the same story again: no request, nothing touched", async () => {
  await reading.activate(StoryId.make(1))
  assert.deepEqual([nodes, attached, opened.length], [3, 3, 3])
})

test("eight records at most: 1..8 left with a line each, then 9 leaves too and 1's is the one dropped", async () => {
  for (let id = 2; id <= 9; id++) {
    await reading.activate(StoryId.make(id))
    updateComposition(line(`l${id}`))
  }
  await reading.activate(StoryId.make(1)) // 9 recorded: nine records, 1 the oldest
  assert.deepEqual(registry.get(composition), line(""))
  await reading.activate(StoryId.make(9))
  assert.deepEqual(registry.get(composition), line("l9"))
})

test("a fast switch: on 21 with 20's line recorded, activate 20, then 22 before 20's reads are back, then 20", async () => {
  // a fast switch: on 21 with 20's line recorded, activate 20, then 22 before 20's reads are back, then 20: each
  // supersedes the one before so only the winning activation attaches, 20's line is never recorded over with the
  // emptied boxes, and 22's read never sees it
  await reading.activate(StoryId.make(20))
  updateComposition(line("mine"))
  await reading.activate(StoryId.make(21))
  let [n, a] = [nodes, attached]
  await Promise.all([
    reading.activate(StoryId.make(20)),
    reading.activate(StoryId.make(22)),
    reading.activate(StoryId.make(20)),
  ])
  assert.deepEqual(
    [registry.get(composition), seen.slice(-3), nodes - n, attached - a],
    [line("mine"), ["mine", "", "mine"], 3, 1],
  )
  // a deleted story: no record, and its id named again (a pre-autoincrement library) is read afresh
  updateComposition(line("dead"))
  ;[n, a] = [nodes, abandoned]
  reading.drop([StoryId.make(20)])
  await reading.activate(StoryId.make(20))
  assert.deepEqual([registry.get(composition), nodes - n, abandoned - a], [line(""), 1, 1]) // a record of 20 would have put "dead" back
})

test("no story (a card tab, an empty library): a line typed is recorded, the slots and the log are empty", async () => {
  // no story (a card tab, an empty library): a line typed is recorded, the slots and the log are empty, the listing
  // names no story, no story route asked, nothing attached; the card is the caller's
  updateComposition(line("left"))
  const before = [opened.length, attached]
  await reading.activate(null)
  assert.deepEqual(
    [registry.get(composition), registry.get(log).nodes.size, registry.get(stories)?.current, opened.length, attached],
    [line(""), 0, null, ...before],
  )
  await reading.activate(StoryId.make(20))
  assert.deepEqual(registry.get(composition), line("left"))
})

test("Ownership starts before loading succeeds: retries and leaving a failed load keep edits made while loading", async () => {
  for (const failure of ["open", "nodes", "card"] as const) {
    let fail = true
    let opens = 0
    let attaches = 0
    const r = createReading({
      openStory: async (id) => {
        opens++
        if (fail && failure === "open") throw new Error("offline")
        return { current: id, stories: [] }
      },
      readNodes: async () => {
        if (fail && failure === "nodes") throw new Error("offline")
        return () => {}
      },
      readCard: async () => {
        if (fail && failure === "card") throw new Error("offline")
        return () => {}
      },
      attach: () => {
        attaches++
      },
      abandon: () => {},
    })
    await assert.rejects(r.activate(StoryId.make(100)), /offline/)
    updateComposition(line("typed after failure"))
    updateComposition({ invocations: ["pack:kept"].map(token) })
    fail = false
    await r.activate(StoryId.make(100))
    assert.deepEqual(
      [opens, attaches, registry.get(composition).text, registry.get(composition).invocations.map((i) => i.resourceId)],
      [2, 1, "typed after failure", ["pack:kept"]],
    )
    await r.activate(StoryId.make(100))
    assert.equal(opens, 2)
    fail = true
    await assert.rejects(r.activate(StoryId.make(101)), /offline/)
    updateComposition(line("belongs to 101"))
    fail = false
    await r.activate(StoryId.make(102))
    await r.activate(StoryId.make(101))
    assert.equal(registry.get(composition).text, "belongs to 101")
    r.deactivate()
  }
})

test("A superseding activation aborts the prior in-flight read immediately without waiting or committing stale state", async () => {
  let release!: () => void
  let entered!: () => void
  const signals: AbortSignal[] = []
  let staleCardCommitted = false
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const partial = createReading({
    openStory: async (id, signal) => {
      if (signal) signals.push(signal)
      order.push(`open ${id}`)
      return { current: id, stories: [] }
    },
    readNodes: async () => {
      if (first) throw new Error("offline")
      return () => {}
    },
    readCard: async () => {
      if (first) {
        entered()
        await new Promise<void>((resolve) => {
          release = resolve
        })
        order.push("old card finished")
        return () => {
          staleCardCommitted = true
        }
      }
      return () => {}
    },
    attach: () => {},
    abandon: () => {},
  })
  const superseded = partial.activate(StoryId.make(201))
  await started
  first = false
  const next = partial.activate(StoryId.make(202))
  assert.equal(signals[0]?.aborted, true, "prior activation signal must abort immediately")
  assert.deepEqual(order, ["open 201", "open 202"], "next activation must start without waiting for superseded read")
  await next
  release()
  await superseded
  assert.equal(staleCardCommitted, false, "superseded activation must never commit stale card state")
  assert.deepEqual(order, ["open 201", "open 202", "old card finished"])
})

test("superseded activation does not clear opening for a newer activation and preserves drafts and queued turns", async () => {
  const open201 = Promise.withResolvers<void>()
  const open202 = Promise.withResolvers<void>()
  const open203 = Promise.withResolvers<void>()
  const waits = new Map<number, Promise<void>>([
    [401, open201.promise],
    [402, open202.promise],
    [403, open203.promise],
  ])
  const signals = new Map<number, AbortSignal>()
  const r = createReading({
    openStory: async (id, signal) => {
      if (signal) signals.set(id, signal)
      await waits.get(id)
      return { current: id, stories: [] }
    },
    readNodes: async (id) => {
      await waits.get(id)
      return () => registry.set(log, L.of({ nodes: [timelineNode(id, null, "prose", `story ${id}`)], head: id as any }))
    },
    readCard: async (id) => {
      await waits.get(id)
      return () => registry.set(card, makeCardView({ id: CardId.make(`card-${id}`) }))
    },
    attach: () => {},
    abandon: () => {},
  })

  // Load 401 with an unsent draft and queued turn
  open201.resolve()
  await r.activate(StoryId.make(401))
  updateComposition(line("unsent-401"))
  registry.set(queued, { line: line("queued-401"), parked: false })

  // Start switching to 402 (pending), then supersede with 403 while 402 is still in flight
  const p402 = r.activate(StoryId.make(402))
  assert.equal(registry.get(opening), true)
  const p403 = r.activate(StoryId.make(403))
  assert.equal(signals.get(402)?.aborted, true)
  assert.equal(signals.get(403)?.aborted, false)
  assert.equal(registry.get(opening), true)

  // Let superseded 402 settle while 403 is still in flight: opening must remain true and 402 must not commit
  open202.resolve()
  await p402
  assert.equal(registry.get(opening), true, "superseded activation must not clear opening for newer activation")
  assert.notEqual(registry.get(stories)?.current, 402)
  assert.notEqual(registry.get(card)?.id, "card-402")

  // Now let 403 settle: opening becomes false and 403 commits
  open203.resolve()
  await p403
  assert.equal(registry.get(opening), false)
  assert.equal(registry.get(stories)?.current, 403)
  assert.equal(registry.get(card)?.id, "card-403")

  // Switch back to 401: both unsent draft and parked queued turn survived the aborted mid-read switch
  await r.activate(StoryId.make(401))
  assert.equal(registry.get(composition).text, "unsent-401")
  assert.deepEqual(registry.get(queued), { line: line("queued-401"), parked: true })
  r.deactivate()
})

test("revising survives story switch and cancels gracefully if the revised node was deleted", async () => {
  const n1 = timelineNode(1, null, "prose", "original")
  let story1Nodes = [n1]
  let currentId: StoryId = StoryId.make(301)
  const r = createReading({
    openStory: async (id) => {
      currentId = id
      return { current: id, stories: [] }
    },
    readNodes: async () => {
      const list = currentId === StoryId.make(301) ? story1Nodes : []
      return () => registry.set(log, L.of({ nodes: list, head: list[list.length - 1]?.id ?? null }))
    },
    readCard: async () => () => {},
    attach: () => {},
    abandon: () => settle(),
  })

  await r.activate(StoryId.make(301))
  updateComposition(line("pre-typed"))
  revise(n1, "text")
  updateComposition({ text: "edited" })
  assert.deepEqual(registry.get(revising), { node: n1.id, field: "text", previous: line("pre-typed") })

  // Switching away clears revising in the active slots (via abandon/settle) without losing the record
  await r.activate(StoryId.make(302))
  assert.equal(registry.get(revising), null)
  assert.deepEqual(registry.get(composition), line(""))

  // Returning to story 301 while n1 still exists restores both composition and revising
  await r.activate(StoryId.make(301))
  assert.deepEqual(registry.get(revising), { node: n1.id, field: "text", previous: line("pre-typed") })
  assert.equal(registry.get(composition).text, "edited")

  // Switching away and returning after n1 was deleted cancels revising and restores the displaced draft
  await r.activate(StoryId.make(302))
  story1Nodes = []
  await r.activate(StoryId.make(301))
  assert.equal(registry.get(revising), null)
  assert.deepEqual(registry.get(composition), line("pre-typed"))

  // A revision sent and not landed when the story is left is settled on the way back: landed, the draft it displaced
  // returns; still on its way, it is on the draft for the attach to settle.
  const send = () => {
    updateComposition(line("pre-typed"))
    revise(n1, "text")
    updateComposition({ text: "submitted revision" })
    const sent = takeOff()
    assert.deepEqual([registry.get(revising), registry.get(composition)], [null, line("")])
    registry.set(draft, {
      parent: null,
      input: { text: "submitted revision" },
      invocations: [],
      fresh: true,
      composition: sent.line,
      revision: sent.revising,
    })
  }
  story1Nodes = [n1]
  await r.activate(StoryId.make(302))
  await r.activate(StoryId.make(301))
  send()
  await r.activate(StoryId.make(302))
  assert.equal(registry.get(draft), null)
  story1Nodes = [n1, timelineNode(2, null, "prose", "submitted revision")]
  await r.activate(StoryId.make(301))
  assert.deepEqual(
    [registry.get(draft), registry.get(revising), registry.get(composition)],
    [null, null, line("pre-typed")],
  )

  send()
  await r.activate(StoryId.make(302))
  await r.activate(StoryId.make(301))
  assert.equal(registry.get(revising), null)
  assert.equal(registry.get(draft)?.revision?.node, n1.id)
  withdraw()
  assert.equal(registry.get(revising)?.node, n1.id)
  assert.equal(registry.get(composition).text, "submitted revision")
  cancelRevise()
  assert.deepEqual(registry.get(composition), line("pre-typed"))
  registry.set(draft, null)

  r.deactivate()
})

let first = true

const order: string[] = []
