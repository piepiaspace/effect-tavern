// A role run alone through a tavern (`agent.run`, `prompt.agent`): the call an app makes on its own model gives the same
// document and the same answer there, on the host's models, roles, Hats and handbook.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import { HatId } from "@effect-tavern/runtime/src/ids.ts"
import { CapabilityError, tavern as at, type Tavern } from "@effect-tavern/sdk"
import {
  compileAgentPrompt,
  runAgent,
  streamAgent,
  type AgentDefinition,
  type AgentRunInput,
} from "@effect-tavern/sdk/agent"
import { Effect } from "effect"
import { open } from "../src/data.ts"
import { app, listen } from "../src/listener.ts"
import { tavern } from "../src/tavern.ts"

const work = { packs: [], cadence: "oneshot" as const, budget: {} }
const keeper = {
  id: "app:keeper",
  name: "Keeper",
  description: "Keeps the light.",
  capabilities: [],
  knowledge: [{ id: "handbook/runtime", defaultMode: "off" }],
  works: {
    tell: {
      ...work,
      prompt: {
        parts: [
          { kind: "literal", role: "system", zone: "static", text: "You keep the light." },
          { kind: "knowledge" },
          { kind: "additions" },
          { kind: "hat", slot: "head" },
          { kind: "input", slot: "question" },
        ],
      },
      completion: { kind: "prose" },
    },
    log: {
      ...work,
      prompt: { parts: [{ kind: "input", slot: "night" }] },
      completion: { kind: "json" },
    },
  },
} satisfies AgentDefinition
const hat = {
  id: HatId.make("voice"),
  name: "Voice",
  narrate: { head: [{ role: "system" as const, text: "Plain words." }] },
}

const tell: AgentRunInput = {
  agent: keeper,
  work: "tell",
  delta: { works: { tell: { userAdditions: "One line.", effort: "low" } } },
  materials: { question: "Is it lit?" },
}
const title: AgentRunInput = {
  agent: "builtin:sweep",
  work: "title",
  materials: { conversation: "Is the light lit?" },
}
const log: AgentRunInput = { agent: keeper, work: "log", materials: { night: "Fog until four." } }
const outputSchema = { type: "object", properties: { fog: { type: "boolean" } }, required: ["fog"] }

const scripted = () => {
  const sent: FakeCall[] = []
  const model = fake((o) => {
    sent.push(o)
    return { text: seen(o).includes("Fog until four.") ? '{"fog":true}' : "It is lit." }
  })
  return { sent, model }
}
/** `fn` on a tavern served as `tavern serve` serves it. */
const served = async (host: ReturnType<typeof tavern>, fn: (on: Tavern) => Promise<void>) => {
  const server = listen(app(host.handler, { bind: "127.0.0.1", hosts: [], lang: "en" }), "127.0.0.1", 0)
  try {
    await fn(at(`http://127.0.0.1:${server.port}`))
  } finally {
    await server.stop(true)
    await Effect.runPromise(host.lib.close)
  }
}
const seen = (o: FakeCall) => o.prompt.map(fakeText).join("\n")

test("a role runs the same on the caller's model and on a tavern's, down to its document", async () => {
  const { sent, model } = scripted()
  const host = tavern({ data: open(":memory:"), model: () => model, pinned: true })
  await served(host, async (on) => {
    const { hat: _none, ...bare } = tell
    for (const [asked, shape] of [
      [{ ...bare, hat }, {}],
      [log, { outputSchema }],
      [title, {}],
    ] as const) {
      const here = await runAgent({ ...asked, ...shape, model })
      const there = await runAgent({ ...asked, ...shape, model: on })
      assert.deepEqual(there, JSON.parse(JSON.stringify(here)))
      const [mine, theirs] = sent.splice(0)
      assert.deepEqual(theirs.prompt, mine.prompt)
      const compiled = compileAgentPrompt(asked)
      assert.deepEqual(await compileAgentPrompt({ ...asked, tavern: on }), JSON.parse(JSON.stringify(compiled)))
      assert.deepEqual(
        compiled.messages.map((m) => [m.role, m.content]),
        mine.prompt.map((m) => [m.role, fakeText(m)]),
      )
    }
    let text = ""
    for await (const f of streamAgent({ ...tell, model: on }))
      if (f.kind === "delta" && f.part.type === "text-delta") text += f.part.text
    assert.equal(text, "It is lit.")
  })
})

test("on a tavern a role runs under the player's settings, the call's over them, with its Hats and its handbook", async () => {
  const { sent, model } = scripted()
  const data = open(":memory:")
  const host = tavern({ data, model: () => model, pinned: true })
  data.hats.put(hat)
  host.lib.agents.set("builtin:sweep", { works: { title: { userAdditions: "In capitals." } } })
  await served(host, async (on) => {
    const read = async (call: AgentRunInput) => {
      sent.length = 0
      await runAgent({ ...call, model: on })
      return seen(sent[0])
    }
    assert.match(await read(title), /In capitals\./)
    const over = await read({ ...title, delta: { works: { title: { userAdditions: "In lower case." } } } })
    assert.match(over, /In lower case\./)
    assert.doesNotMatch(over, /In capitals\./)
    // the tavern's own Hat and handbook page, each named in the call's settings
    assert.match(await read({ ...tell, delta: { works: { tell: { hat: "voice" } } } }), /Plain words\./)
    const plain = await read(tell)
    const studied = await read({ ...tell, delta: { knowledge: { "handbook/runtime": "always" } } })
    assert.ok(studied.length > plain.length + 2000)
  })
})

test("a work with no model set says which it is; none is borrowed for it", async () => {
  const host = tavern({ data: open(":memory:") })
  await served(host, async (on) => {
    const failed = await runAgent({ ...tell, model: on }).then(
      () => assert.fail("no model was set"),
      (e: unknown) => e,
    )
    assert.ok(failed instanceof CapabilityError)
    assert.deepEqual([failed.capability, failed.code], ["agent", "no-model"])
    const { agent, work } = failed.fault as { agent?: string; work?: string }
    assert.deepEqual([agent, work], ["app:keeper", "tell"])
  })
})
