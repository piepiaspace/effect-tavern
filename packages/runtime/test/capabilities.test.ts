// Each capability alone, as an SDK caller holds it: JSON in, JSON out, a plain Promise, no story.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake } from "@effect-tavern/provider"
import { handoff } from "../src/capabilities/handoff.ts"
import { lookup } from "../src/capabilities/lookup.ts"
import { polish } from "../src/capabilities/polish.ts"
import { act, holdsAt, patch } from "../src/capabilities/world.ts"
import { CapabilityError, CapabilityName } from "../src/capabilities/env.ts"
import { doors, inProcessOnly } from "../src/capabilities/doors.ts"
import * as sdk from "../src/capabilities/index.ts"
import { ResourceId } from "../src/ids.ts"
import { chat } from "./cards/index.ts"

const stateSpec = {
  schema: { type: "object", properties: { hp: { type: "integer", minimum: 0 } }, required: ["hp"] },
  initial: { hp: 3 },
}
const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => assert.fail("expected a refusal"),
    (e: unknown) => e,
  )
  assert.ok(e instanceof CapabilityError, String(e))
  return e
}

test("the world engine checks a condition and a player's edit with no model and no story", async () => {
  assert.deepEqual(await holdsAt({ stateSpec, state: { hp: 0 }, when: { path: "state.hp", op: "lte", value: 0 } }), {
    holds: true,
  })
  assert.deepEqual(await patch({ stateSpec, state: { hp: 3 }, patches: [{ op: "replace", path: "/hp", value: 1 }] }), {
    state: { hp: 1 },
    derived: {},
  })
  assert.equal(
    (await refusal(patch({ stateSpec, state: { hp: 3 }, patches: [{ op: "replace", path: "/mp", value: 1 }] }))).code,
    "rejected",
  )
  // an act needs the card's code, and the code needs a sandbox the caller provides
  const action = { type: "rest" }
  assert.equal((await refusal(act({ stateSpec, state: { hp: 3 }, action, node: 0 }))).code, "rejected")
  const code = "export function act(state) { return { state } }"
  assert.equal(
    (await refusal(act({ stateSpec, logic: code, state: { hp: 3 }, action, node: 0 }))).code,
    "sandbox-fault",
  )
})

test("lookup is usable with no narration after it: what the player invoked comes back delivered", async () => {
  const card = {
    ...chat,
    lore: [
      {
        id: "guide",
        access: { model: false, player: true },
        residency: "turn" as const,
        layers: ["GUIDE ONE"],
        unlock: { all: [] },
        offer: { all: [] },
      },
    ],
  }
  let asked = 0
  const out = await lookup(
    {
      card,
      turns: [{ id: 0, input: "", prose: "The hall is quiet." }],
      input: { text: "read", invoke: [ResourceId.make("card:guide")] },
    },
    {
      model: fake(() => {
        asked++
        return { text: "{}" }
      }),
    },
  )
  assert.deepEqual(
    out.deliveries.map((d) => [d.resourceId, d.text]),
    [["card:guide", "GUIDE ONE"]],
  )
  assert.deepEqual(out.recalledNotes, [])
  assert.equal(asked, 0) // nothing to look up beyond the invoked: no model asked
  assert.equal(
    (
      await refusal(
        lookup(
          { card, input: { text: "read", invoke: [ResourceId.make("card:none")] } },
          { model: fake(() => ({ text: "{}" })) },
        ),
      )
    ).code,
    "rejected",
  )
})

test("compactHandoff and polish take an app's own turns and prose", async () => {
  const out = await handoff(
    {
      turns: [
        { id: 4, input: "Open the gate.", prose: "The gate groans open onto the moor." },
        { id: 5, input: "Walk on.", prose: "Mist closes behind." },
      ],
      priorHandoff: "They came north in winter.",
    },
    {
      model: fake((o) => {
        const sent = JSON.stringify(o.prompt)
        assert.ok(sent.includes("The gate groans open") && sent.includes("They came north in winter."))
        return { text: JSON.stringify({ handoff: " North, through the gate, into mist. " }) }
      }),
    },
  )
  assert.deepEqual(out, { handoff: "North, through the gate, into mist." })
  // a model fault reaches the caller as a CapabilityError naming the capability
  const failed = await refusal(
    polish(
      { prose: `${"雨".repeat(240)}。他的指节攥得发白。`, lexicon: [{ id: "k", pattern: "指节.{0,18}?白" }] },
      { model: fake(() => ({ text: "not json" })) },
    ),
  )
  assert.equal(failed.capability, "polish")
  assert.equal(failed.code, "model-fault")
})

test("every operation of every capability the SDK exports has a door, or says why it has none", () => {
  const reached = new Set<unknown>([...Object.values(doors).map((d) => d.run), ...inProcessOnly.map((o) => o.run)])
  const offered = Object.entries(sdk).flatMap(([name, value]) => {
    const live = typeof value === "function" && "live" in value ? (value.live as Record<string, unknown>) : undefined
    return live ? Object.entries(live).map(([op, run]) => ({ at: `${name}.live.${op}`, run })) : []
  })
  assert.ok(offered.length >= Object.keys(doors).length)
  assert.deepEqual(
    offered.filter((o) => !reached.has(o.run)).map((o) => o.at),
    [],
  )
  // and every capability by name has one
  const named = new Set(Object.values(doors).map((d) => d.capability))
  assert.deepEqual(
    CapabilityName.literals.filter((c) => !named.has(c)),
    [],
  )
})
