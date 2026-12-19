// turn-fold.ts `replayPatch`: a stored op whose path is gone after an ancestor changed is skipped, never re-aimed.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { replayPatch } from "../src/turn-fold.ts"

test("a stale replace is skipped, never turned into an add of a key the state's shape no longer has", () => {
  // a descendant replaced /boss/hp while the boss was a beast; an ancestor's record rerun made it a man, who has none
  assert.deepEqual(
    replayPatch({ boss: { kind: "man", mood: "calm" }, note: "" }, [
      { op: "replace", path: "/boss/hp", value: 5 },
      { op: "replace", path: "/note", value: "struck" },
    ]),
    { boss: { kind: "man", mood: "calm" }, note: "struck" },
  )
  // a descendant replaced the third of three; the rerun left two, and the third is not brought back
  assert.deepEqual(replayPatch({ items: ["a", "b"] }, [{ op: "replace", path: "/items/2", value: "c" }]), {
    items: ["a", "b"],
  })
})
