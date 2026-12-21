import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, type Fault } from "@effect-tavern/provider"
import { consolidateDream, lookup } from "@effect-tavern/sdk/context"
import { narrate } from "@effect-tavern/sdk/narrate"
import { polish } from "@effect-tavern/sdk/polish"
import { record, theater } from "@effect-tavern/sdk/record"
import { chat } from "../../runtime/test/cards/index.ts"
import { refusal } from "./support.ts"

test("every agent stage reports a native tools conflict before sending a request", async () => {
  let sent = 0
  const model = {
    ...fake(() => {
      sent++
      return { text: "" }
    }),
    tools: false,
  }
  const agent = { model, execution: "agent" as const }
  const scene = { kind: "prose" as const, prose: "A blue boat came ashore." }
  const turns = [{ id: 0, input: "Wait.", prose: scene.prose }]
  const stateSpec = {
    schema: { type: "object", properties: { hp: { type: "integer" } }, required: ["hp"] },
    initial: { hp: 3 },
  }
  const card = {
    ...chat,
    lore: [{ id: "boat", title: "A boat", layers: ["It is blue."], unlock: { all: [] }, offer: { any: [] } }],
    theaters: [],
  }
  const input = { text: "Look at the boat." }
  const calls = {
    lookup: () => lookup({ ...agent, card, input, turns }),
    narrate: () => narrate({ ...agent, card, input }),
    polish: () => polish({ ...agent, prose: scene.prose, minLength: 0, lexicon: [{ id: "blue", pattern: "blue" }] }),
    record: () => record({ ...agent, stateSpec, priorState: stateSpec.initial, scene }),
    theater: () =>
      theater({
        ...agent,
        scene,
        context: {},
        mode: "demand",
        theater: { id: "letter", text: "A sailor writes home." },
      }),
    dream: () => consolidateDream({ ...agent, turns }),
  }
  for (const [stage, invoke] of Object.entries(calls)) {
    const failure = await refusal(invoke())
    assert.equal(failure.code, "protocol-conflict", stage + " " + failure.message)
    assert.deepEqual(
      (failure.fault as Fault).conflicts?.map((c) => c.code),
      ["tools-unsupported"],
      stage,
    )
  }
  assert.equal(sent, 0)
})
