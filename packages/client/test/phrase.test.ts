// The declared rules in words: `full`'s ending, and the shapes the other cards use.
import { test } from "vite-plus/test"
import { full } from "../../runtime/test/cards/index.ts"
import assert from "node:assert/strict"
import { cond, labels } from "@effect-tavern/runtime/src/phrase.ts"
import { compileState } from "@effect-tavern/runtime/src/state.ts"

const by = labels(compileState(full.state))
test("conditions read in the card's own labels", () => {
  assert.equal(cond(full.over!, by), "体力 = 0 or 对手体力 = 0")
  assert.equal(
    cond(
      { all: [{ path: "bond", op: "gte", value: 8 }, { not: { any: [{ event: "x" }, { path: "/hp", is: 0 }] } }] },
      by,
    ),
    "信任 ≥ 8 and not (on x or 体力 = 0)",
  )
  assert.deepEqual([cond({ any: [] }, by), cond({ all: [] }, by)], ["never", "always"]) // a lore entry that never unlocks
  assert.deepEqual([cond({ path: "恋人", is: true }, by), cond({ path: "恋人", is: false }, by)], ["恋人", "not 恋人"])
})
