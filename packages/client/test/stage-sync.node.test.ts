import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { Page } from "../src/tab-state.ts"
import { createStageSync, PAGE_TIER, tierOf, type TimelineMark } from "../src/stage-sync.ts"

// The stage over a fake server: one card whose timeline key a write may move, reads counted and, when asked, held at
// a gate the test opens. Writes are promises the test lands or fails, so every interleaving is spelled out.
const stageOn = (start: Page, opts: { story?: boolean } = {}) => {
  let page: Page = start
  let story = opts.story ?? true
  let serverKey = "k0"
  let serverId = "card"
  let held: TimelineMark | null = { id: "card", timelineKey: "k0" }
  const count = { card: 0, nodes: 0 }
  let cardGate: ReturnType<typeof Promise.withResolvers<void>> | undefined
  const sync = createStageSync({
    tier: () => tierOf(page),
    view: () => held,
    storyCard: () => (story ? "card" : null),
    readCard: async () => {
      count.card++
      const at = { id: serverId, timelineKey: serverKey } // what the server says when the read reaches it
      if (cardGate) await cardGate.promise
      held = at
      return true
    },
    readNodes: async () => {
      count.nodes++
      return true
    },
  })
  /** A write sent now: `land` applies it on the server (moving the key when asked) and answers. */
  const write = (moves: boolean) => {
    const answer = Promise.withResolvers<void>()
    let settled = false
    const done = sync
      .wrote(
        answer.promise.then(() => {
          if (moves) serverKey += "'"
        }),
      )
      .then(
        () => (settled = true),
        (e: unknown) => {
          settled = true
          throw e
        },
      )
    return {
      done,
      settled: () => settled,
      land: () => answer.resolve(),
      fail: () => answer.reject(new Error("refused")),
    }
  }
  return {
    sync,
    count,
    write,
    go: (p: Page) => {
      page = p
    },
    setStory: (on: boolean) => {
      story = on
    },
    switchCard: (id: string) => {
      serverId = id
    },
    holdCard: () => (cardGate = Promise.withResolvers<void>()),
    releaseCard: () => {
      const g = cardGate
      cardGate = undefined
      g?.resolve()
    },
    view: () => held,
    /** A card read someone else sends (a navigation): begun now, at what the server says now; the returned call
     *  lands it. */
    externalRead: () => {
      const landed = sync.cardRead()
      const at = { id: serverId, timelineKey: serverKey }
      return () => {
        held = at
        landed()
      }
    },
  }
}
/** Lets every promise already settled run its reactions (no timers: microtasks only). */
const drain = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

test("every page kind has a tier, inspect included", () => {
  assert.equal(tierOf({ inspect: 7 } as Page), 2)
  assert.equal(tierOf({ calls: 7 } as Page), 0)
  assert.deepEqual(
    Object.entries(PAGE_TIER)
      .filter(([, t]) => t === 0)
      .map(([k]) => k)
      .sort(),
    ["calls", "chat", "home", "manuscript", "prompt-tree", "settings", "workshop"],
  )
  assert.deepEqual(
    Object.entries(PAGE_TIER)
      .filter(([, t]) => t === 1)
      .map(([k]) => k)
      .sort(),
    ["card", "writing"],
  )
})

test("tier 0: a write reads nothing and resolves once it lands; the reader's reveal reads card and nodes once", async () => {
  const s = stageOn("settings")
  const w = s.write(true)
  w.land()
  await w.done
  assert.deepEqual(s.count, { card: 0, nodes: 0 })
  const again = s.write(true)
  again.land()
  await again.done
  assert.deepEqual(s.count, { card: 0, nodes: 0 })
  s.go("reader")
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 1, nodes: 1 })
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 1, nodes: 1 }, "nothing is owed twice")
})

test("tier 0: a write that leaves the key alone owes the card only", async () => {
  const s = stageOn("manuscript")
  const w = s.write(false)
  w.land()
  await w.done
  s.go("reader")
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 1, nodes: 0 })
})

test("tier 1: one card read after the write; a moved key owes the nodes to the reader", async () => {
  const s = stageOn("writing")
  const w = s.write(true)
  w.land()
  await w.done
  assert.deepEqual(s.count, { card: 1, nodes: 0 })
  assert.equal(s.view()?.timelineKey, "k0'")
  s.go("card")
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 1, nodes: 0 }, "the card page does not draw the log")
  s.go("reader")
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 1, nodes: 1 }, "the reader reads only the nodes it was owed")
})

test("tier 2: card always, nodes only for a moved key on a story", async () => {
  const s = stageOn("reader")
  const still = s.write(false)
  still.land()
  await still.done
  assert.deepEqual(s.count, { card: 1, nodes: 0 })
  const moved = s.write(true)
  moved.land()
  await moved.done
  assert.deepEqual(s.count, { card: 2, nodes: 1 })
  s.setStory(false)
  const bare = s.write(true)
  bare.land()
  await bare.done
  assert.deepEqual(s.count, { card: 3, nodes: 1 }, "no story, no nodes")
})

test("K rapid writes: one trailing card read, and no caller resolves before it lands", async () => {
  const s = stageOn("writing")
  const ws = [s.write(false), s.write(false), s.write(false)]
  s.holdCard()
  ws[0].land()
  await drain()
  ws[1].land()
  await drain()
  assert.deepEqual(s.count, { card: 0, nodes: 0 }, "a write still queued skips the earlier read")
  ws[2].land()
  await drain()
  assert.deepEqual(s.count, { card: 1, nodes: 0 })
  assert.ok(!ws.some((w) => w.settled()), "every caller waits for the covering read")
  s.releaseCard()
  await Promise.all(ws.map((w) => w.done))
  assert.deepEqual(s.count, { card: 1, nodes: 0 })
})

test("a write landing during a read gets a read of its own after it", async () => {
  const s = stageOn("reader")
  const first = s.write(false)
  s.holdCard()
  first.land()
  await drain()
  assert.equal(s.count.card, 1)
  const second = s.write(true)
  second.land()
  await drain()
  assert.equal(s.count.card, 1, "one read at a time")
  s.releaseCard()
  await first.done
  await second.done
  assert.deepEqual(s.count, { card: 2, nodes: 1 })
})

test("a failed write rejects and owes nothing; beside a landed one it costs no extra read", async () => {
  const s = stageOn("writing")
  const lone = s.write(true)
  lone.fail()
  await assert.rejects(lone.done)
  assert.deepEqual(s.count, { card: 0, nodes: 0 })
  const ok = s.write(false)
  const bad = s.write(false)
  ok.land()
  await drain()
  bad.fail()
  await ok.done
  await assert.rejects(bad.done)
  assert.deepEqual(s.count, { card: 1, nodes: 0 })
})

test("a PromptReturn: writing over a preview, back to the preview, then to the reader", async () => {
  // prompt-tree -> (openPreviewEditor) writing with { page: "prompt-tree", story, card } under it
  const s = stageOn("prompt-tree")
  s.go("writing")
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 0, nodes: 0 }, "nothing owed yet")
  const w = s.write(true)
  w.land()
  await w.done
  assert.deepEqual(s.count, { card: 1, nodes: 0 })
  s.go("prompt-tree") // close() restores the preview's address: tier 0, no reveal
  const again = s.write(false)
  again.land()
  await again.done
  assert.deepEqual(s.count, { card: 1, nodes: 0 })
  s.go("reader")
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 2, nodes: 1 }, "the card the preview's write owed, the nodes the editor's owed")
})

test("a navigation's own card read settles what it covers; one begun before the write does not", async () => {
  const s = stageOn("manuscript")
  const early = s.externalRead() // a read already on its way when the write lands, answering the old card
  const w = s.write(true)
  w.land()
  await w.done
  early()
  s.go("reader")
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 1, nodes: 1 }, "the early read did not settle the write")

  const w2 = s.write(true)
  s.go("manuscript")
  w2.land()
  await w2.done
  s.go("reader")
  s.externalRead()() // toReader's own read, sent after the write landed: the moved key comes with it
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 1, nodes: 2 }, "no second card read; the nodes once")
})

test("a view of another card cannot be compared: the nodes are owed", async () => {
  const s = stageOn("settings")
  const w = s.write(false)
  w.land()
  await w.done
  s.switchCard("other")
  s.go("reader")
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 1, nodes: 1 })
})

test("a reveal while a write is out waits for it and reads once", async () => {
  const s = stageOn("settings")
  const w = s.write(true)
  s.go("reader")
  const revealed = s.sync.reveal()
  await drain()
  assert.deepEqual(s.count, { card: 0, nodes: 0 })
  w.land()
  await w.done
  await revealed
  assert.deepEqual(s.count, { card: 1, nodes: 1 })
})

test("a nodes read begun after the write settles the nodes even when the card lands after it", async () => {
  const s = stageOn("home")
  const w = s.write(true)
  w.land()
  await w.done
  s.go("reader") // a story activated: nodes and card read side by side, the nodes landing first
  const nodes = s.sync.nodesRead()
  const card = s.externalRead()
  nodes()
  card()
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 0, nodes: 0 })
})

test("a write while another card is browsed over the story owes the story's nodes; browsing alone owes nothing", async () => {
  const s = stageOn("reader")
  s.go("card") // the shelf's other card, its page over the story
  s.switchCard("other")
  s.externalRead()()
  s.switchCard("card")
  s.go("reader") // toReader reads the story's own card back
  s.externalRead()()
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 0, nodes: 0 }, "browsing with no write in between owes nothing")

  s.go("card")
  s.switchCard("other")
  s.externalRead()()
  const w = s.write(false) // the browsed card's key stays put: its view says nothing of the story's timeline
  w.land()
  await w.done
  assert.deepEqual(s.count, { card: 1, nodes: 0 }, "tier 1 reads the browsed card, never the nodes")
  s.switchCard("card")
  s.go("reader")
  s.externalRead()()
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 1, nodes: 1 }, "the reader reads the nodes once")
  await s.sync.reveal()
  assert.deepEqual(s.count, { card: 1, nodes: 1 })
})
