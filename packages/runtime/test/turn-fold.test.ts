// turn-fold.ts `replayPatch`: a stored op whose path is gone after an ancestor changed is skipped, never re-aimed; and
// derived.ts: a source whose patches, replayed whole, leave a state its shape no longer admits is dropped, with why.
import { fake } from "@effect-tavern/provider"
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { makeSession } from "../src/session.ts"
import { replayPatch } from "../src/turn-fold.ts"
import { committed, laid } from "../support/perform.ts"
import { chat } from "./cards/index.ts"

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

const branch = (kind: string, extra: Record<string, unknown>) => ({
  type: "object",
  properties: { kind: { const: kind }, ...extra },
  required: ["kind"],
  additionalProperties: false,
})
const armory: Card = {
  ...chat,
  state: {
    schema: {
      type: "object",
      properties: {
        gear: {
          anyOf: [branch("sword", { sharp: { type: "boolean" } }), branch("bow", { arrows: { type: "integer" } })],
        },
        note: { type: "string" },
      },
      required: ["gear", "note"],
    },
    initial: { gear: { kind: "sword" }, note: "" },
  },
}

test("a source a switched union branch no longer admits is dropped whole, with its reason, and the rest still lands", () => {
  const S = makeSession({ card: armory, rows: () => ({}), model: () => fake(() => ({ text: "" })) })
  const root = laid(S, { text: "The armory." }).node!.id
  const child = laid(S, { text: "A whetstone." }, root).node!.id
  // a field of the branch the value is in is the player's to write
  committed(S.perform({ kind: "setField", node: child, patches: [{ op: "add", path: "/gear/sharp", value: true }] }))
  committed(S.perform({ kind: "setField", node: child, patches: [{ op: "replace", path: "/note", value: "honed" }] }))
  assert.deepEqual(S.node(child).state, { gear: { kind: "sword", sharp: true }, note: "honed" })
  // the root's own edit switches the branch under what the child stored: the child's add would land a key a bow has not
  committed(
    S.perform({ kind: "setField", node: root, patches: [{ op: "replace", path: "/gear", value: { kind: "bow" } }] }),
  )
  assert.deepEqual(S.node(child).state, { gear: { kind: "bow" }, note: "honed" })
  const [sharpened, noted] = S.detail(child).sources
  assert.equal(typeof sharpened.dropped, "string")
  assert.equal(noted.dropped, undefined)
  assert.ok(S.detail(root).sources.every((s) => s.dropped === undefined))
  // the stored fact stays on its node: switched back, it lands again
  committed(
    S.perform({ kind: "setField", node: root, patches: [{ op: "replace", path: "/gear", value: { kind: "sword" } }] }),
  )
  assert.deepEqual(S.node(child).state, { gear: { kind: "sword", sharp: true }, note: "honed" })
  assert.ok(S.detail(child).sources.every((s) => s.dropped === undefined))
})
