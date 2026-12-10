// The declared rules in words: the wuxia card's ending and patches, and the shapes the other cards use.
import { test } from "vite-plus/test"
import { full } from "../../runtime/test/cards/index.ts"
import assert from "node:assert/strict"
import { cond, labels, patchOp } from "@effect-tavern/runtime/src/phrase.ts"
import { compileState } from "@effect-tavern/runtime/src/state.ts"

const by = labels(compileState(full.state))
test("conditions and patches read in the card's own labels", () => {
  assert.equal(cond(full.over!, by), "体力 = 0 or 敌手 = 0")
  assert.equal(
    cond(
      { all: [{ path: "bond", op: "gte", value: 8 }, { not: { any: [{ event: "x" }, { path: "/hp", is: 0 }] } }] },
      by,
    ),
    "交情 ≥ 8 and not (on x or 体力 = 0)",
  )
  assert.deepEqual([cond({ any: [] }, by), cond({ all: [] }, by)], ["never", "always"]) // a lore entry that never unlocks
  assert.deepEqual([cond({ path: "恋人", is: true }, by), cond({ path: "恋人", is: false }, by)], ["恋人", "not 恋人"])
  assert.deepEqual(
    [
      patchOp({ op: "replace", path: "/hp", value: 7 }, by),
      patchOp({ op: "add", path: "/scene/place", value: "渡口" }, by),
      patchOp({ op: "remove", path: "/foe" }, by),
    ],
    ["体力 = 7", "scene.place = 渡口", "remove 敌手"],
  )
})
