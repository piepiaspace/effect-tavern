import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { createMediaScheduler } from "../src/media-scheduler.ts"

const fakeClock = () => {
  let nextId = 1
  const queue = new Map<number, () => void>()
  const scheduleFrame = (cb: () => void) => {
    const id = nextId++
    queue.set(id, cb)
    return id
  }
  const cancelFrame = (id: number) => {
    queue.delete(id)
  }
  const tick = () => {
    const batch = [...queue.values()]
    queue.clear()
    for (const cb of batch) cb()
  }
  return { scheduleFrame, cancelFrame, tick, pendingFrames: () => queue.size }
}

test("enforces startsPerFrame and maxInFlight budgets and prioritizes newest entries (LIFO)", () => {
  const clock = fakeClock()
  const scheduler = createMediaScheduler({
    startsPerFrame: 2,
    completionsPerFrame: 1,
    maxInFlight: 3,
    scheduleFrame: clock.scheduleFrame,
    cancelFrame: clock.cancelFrame,
  })
  const started: number[] = []
  const tokens = [1, 2, 3, 4, 5].map((id) => scheduler.requestStart(() => started.push(id)))

  // Frame 1: startsPerFrame = 2, LIFO picks 5 then 4
  clock.tick()
  assert.deepEqual(started, [5, 4])
  assert.equal(scheduler.stats().inFlight, 2)

  // Frame 2: maxInFlight = 3 allows only 1 more start (3)
  clock.tick()
  assert.deepEqual(started, [5, 4, 3])
  assert.equal(scheduler.stats().inFlight, 3)

  // Frame 3: still at maxInFlight, nothing starts
  clock.tick()
  assert.deepEqual(started, [5, 4, 3])

  // Finish one active slot and cancel queued entry 2 before it starts
  tokens[1]() // cancel id=2 while queued
  scheduler.finishStart(tokens[4]) // finish id=5
  clock.tick()
  assert.deepEqual(started, [5, 4, 3, 1])
  assert.equal(scheduler.stats().pendingStarts, 0)
})

test("paces completionsPerFrame and honors cancelled commits", () => {
  const clock = fakeClock()
  const scheduler = createMediaScheduler({
    startsPerFrame: 4,
    completionsPerFrame: 2,
    maxInFlight: 6,
    scheduleFrame: clock.scheduleFrame,
    cancelFrame: clock.cancelFrame,
  })
  const committed: number[] = []
  scheduler.requestCommit(() => committed.push(1))
  const cancelSecond = scheduler.requestCommit(() => committed.push(2))
  scheduler.requestCommit(() => committed.push(3))
  scheduler.requestCommit(() => committed.push(4))

  cancelSecond()
  // Frame 1: commits 1 and 3 (skipping cancelled 2)
  clock.tick()
  assert.deepEqual(committed, [1, 3])
  assert.equal(scheduler.stats().pendingCommits, 1)

  // Frame 2: commits 4
  clock.tick()
  assert.deepEqual(committed, [1, 3, 4])
  assert.equal(scheduler.stats().pendingCommits, 0)
  assert.equal(clock.pendingFrames(), 0)
})
