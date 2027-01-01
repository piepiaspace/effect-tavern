import type { NamedAnchor } from "@effect-tavern/runtime/src/storage.ts"
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { formatTime } from "../src/clock.ts"
import { milestoneNames, withMilestone } from "../src/milestone-names.ts"

const at = new Date(2020, 4, 6, 3, 11).getTime()
const kept = (id: string, name: string, createdAt = at) => ({ id, name, createdAt }) as NamedAnchor
/** Given as the list holds them, the newest first. */
const called = (...anchors: NamedAnchor[]) => {
  const names = milestoneNames(anchors)
  return anchors.map((a) => names.get(a.id)!.called)
}

test("a name alone is enough until another has it; then its time, and then its place", () => {
  const time = formatTime(at)
  assert.deepEqual(called(kept("b", "第二幕"), kept("a", "第一幕")), ["第二幕", "第一幕"])
  assert.deepEqual(called(kept("b", "稿", at + 60_000), kept("a", "稿")), [
    `稿 · ${formatTime(at + 60_000)}`,
    `稿 · ${time}`,
  ])
  assert.deepEqual(called(kept("c", "稿"), kept("b", "稿"), kept("a", "稿")), [
    `稿 · ${time} #3`,
    `稿 · ${time} #2`,
    `稿 · ${time}`,
  ])
})

test("one named by its time does not say it twice", () => {
  const time = formatTime(at)
  assert.deepEqual(called(kept("b", time), kept("a", time)), [`${time} #2`, time])
})

test("a name that spells another's is still told from it", () => {
  const time = formatTime(at)
  const names = called(kept("d", `${time} #2`), kept("c", time), kept("b", `${time}  #2`), kept("a", time))
  assert.equal(new Set(names).size, 4, names.join())
})

test("one that the list was read with already is not put in it again", () => {
  const all = [kept("b", "二"), kept("a", "一")]
  assert.equal(withMilestone(all, kept("b", "二")), all)
  assert.deepEqual(
    withMilestone(all, kept("c", "三")).map((a) => a.id),
    ["c", "b", "a"],
  )
})
