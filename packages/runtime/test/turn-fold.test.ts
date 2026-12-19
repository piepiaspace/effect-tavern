// turn-fold.ts `replayPatch`: a stored op whose path is gone after an ancestor changed is skipped, never re-aimed; and
// derived.ts: a source whose patches, replayed whole, leave a state its shape no longer admits is dropped, with why.
import { fake, fakeText, type FakeReply } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { foldIn } from "../src/derived.ts"
import type { Turn } from "../src/journal.ts"
import { makeSession } from "../src/session.ts"
import { compileState } from "../src/state.ts"
import { replayPatch } from "../src/turn-fold.ts"
import { committed, laid } from "../support/perform.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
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

test("each source is judged as a step: a record that passes through a misfit is dropped, though an amendment after it fits again", () => {
  const compiled = compileState({
    schema: {
      type: "object",
      properties: { a: { type: "integer", maximum: 5 }, b: { type: "string" } },
      required: ["a", "b"],
    },
    initial: { a: 0, b: "" },
  })
  const turn = {
    input: { text: "" },
    record: {
      patches: [
        { op: "replace", path: "/a", value: 9 },
        { op: "replace", path: "/b", value: "x" },
      ],
      events: [],
    },
    amendments: [{ kind: "setField", patches: [{ op: "replace", path: "/a", value: 1 }] }],
  } as unknown as Turn
  const fold = foldIn(compiled)(compiled.initial, turn)
  assert.deepEqual(fold.state, { a: 1, b: "" })
  assert.deepEqual(
    fold.dropped?.map((d) => d.at),
    ["record"],
  )
})

const run = (events: Stream.Stream<unknown, unknown>) => Effect.runPromise(Stream.runDrain(events))

test("a reword narrates on its pre as the fold lands it: an act's write a switched branch no longer admits is not read", async () => {
  const narrated: string[] = []
  const model = fake((o): FakeReply => {
    const doc = readStage(o)
    if (doc.phase === "narrate") narrated.push(o.prompt.map(fakeText).join("\n"))
    return defaultAnswer(doc)
  })
  const whet = "export function act(s) { return { state: { ...s, gear: { ...s.gear, sharp: true } } } }"
  const S = makeSession({
    card: { ...armory, logic: whet },
    rows: () => ({}),
    model: () => model,
    preparePure: bunPreparePure,
  })
  const root = laid(S, { text: "The armory." }).node!.id
  await run(S.perform({ kind: "advance", parent: root, action: { type: "whet" }, input: { text: "Whet it." } }))
  const turn = S.log.head!
  assert.match(narrated.at(-1)!, /"sharp":true/)
  committed(
    S.perform({
      kind: "setField",
      node: root,
      patches: [{ op: "replace", path: "/gear", value: { kind: "bow", arrows: 1 } }],
    }),
  )
  assert.deepEqual(S.node(turn).state, { gear: { kind: "bow", arrows: 1 }, note: "" })
  await run(S.perform({ kind: "reword", node: turn }))
  assert.doesNotMatch(narrated.at(-1)!, /sharp/)
})
