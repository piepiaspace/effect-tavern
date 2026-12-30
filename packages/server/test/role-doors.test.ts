// One role, as the player set it, whichever door its work comes in by: a story's turn, a capability called alone, the
// host's preview and the offline compiler give the provider the same prompt, the same tools and the same effort.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import type { AgentDefinition, AgentDelta } from "@effect-tavern/runtime/src/agents/index.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { CardId, HatId, ModelId, ProductId, ProviderId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { narrate } from "@effect-tavern/sdk/narrate"
import { compileNarratePrompt, compileOffstagePrompt } from "@effect-tavern/sdk/prompt"
import { theater } from "@effect-tavern/sdk/record"
import { Effect } from "effect"
import { open } from "../src/data.ts"
import { shelf } from "../src/shelf.ts"
import { tavern } from "../src/tavern.ts"
import { collect } from "./helpers.ts"

const NARRATOR = "builtin:narrator"
const hat = {
  id: HatId.make("voice"),
  name: "Voice",
  narrate: { head: [{ role: "system" as const, text: "Plain words." }] },
  review: { head: [{ role: "system" as const, text: "Read closely." }] },
}
const plain = {
  id: CardId.make("bell"),
  fiction: [{ id: "tower", text: "A bell tower by the sea." }],
  greetings: [],
  lore: [],
  guard: [],
}
const worn = hat.id
const effortOf = (o: FakeCall) =>
  (o.providerOptions as { compat?: { reasoningEffort?: string } } | undefined)?.compat?.reasoningEffort
/** What the provider was given: its prompt, its tools, its effort. */
const received = (o: FakeCall) => ({
  prompt: o.prompt.map((m) => [m.role, fakeText(m)]),
  tools: (o.tools ?? []).map((t) => t.name).sort(),
  effort: effortOf(o),
})
const document = (messages: readonly { readonly role: string; readonly content: unknown }[]) =>
  messages.map((m) => [m.role, m.content])

const host = (card: Card, agents: Record<string, AgentDelta>, asks: string) => {
  const data = open(":memory:")
  const sent: FakeCall[] = []
  const model = {
    ...fake((o) => {
      sent.push(o)
      const doc = readStage(o)
      if (o.prompt.some((m) => fakeText(m).includes("Only the witness")))
        return { text: JSON.stringify({ witness: "I saw it." }) }
      if (doc.phase !== "narrate") return defaultAnswer(doc)
      return doc.tools.includes("deliver")
        ? { text: "", toolCalls: [{ name: "deliver", input: { text: "The bell rang." } }] }
        : { text: "The bell rang." }
    }),
    effort: "high" as const,
  }
  const running = tavern({ data, model: () => model, pinned: true })
  data.hats.put(hat)
  shelf(data).install(card, { via: "file" }, { replace: true })
  for (const [id, delta] of Object.entries(agents)) running.lib.agents.set(id, delta)
  return {
    ...running,
    data,
    model,
    /** The turn a story of the card makes of `command`. */
    play: (command: Parameters<ReturnType<typeof running.lib.turn>["start"]>[0]) => {
      const story = StoryId.make(running.lib.stories.create(card.id))
      return collect(running.lib.turn(story).start(command))
    },
    /** The one request `work` made of the provider for what is asked here. */
    asked: async (work: () => Promise<unknown>) => {
      sent.length = 0
      await work()
      const [one, ...more] = sent.filter((o) => o.prompt.some((m) => fakeText(m).includes(asks)))
      assert.equal(more.length, 0)
      return received(one)
    },
    post: (name: string, body: unknown) =>
      running.handler(
        new Request(`http://127.0.0.1:7777/capabilities/${name}`, { method: "POST", body: JSON.stringify(body) }),
      ),
    close: async () => {
      await Effect.runPromise(running.lib.close)
      data.close()
    },
  }
}

test("the narrator is one role through a story, a capability alone, the preview and the offline compiler", async () => {
  const card: Card = {
    ...plain,
    theaters: [],
    pipeline: { lookup: false, polish: false, record: false, theater: false, offstage: false },
  }
  for (const loop of [false, true]) {
    const settings = {
      [NARRATOR]: {
        works: { narrate: { hat: worn, userAdditions: "Keep the salt wind." } },
        packs: { narrate: loop },
      },
    }
    const h = host(card, settings, "Knock.")
    try {
      const { default: _default, ...pack } = h.data.packs.listMarked().find((p) => p.default)!
      const asks = { card, rows: { pack }, turns: [], input: { text: "Knock." } }
      const call = { ...asks, notes: [] } // a story always has a notebook, so its narrator is offered it
      const turn = await h.asked(() => h.play({ kind: "advance", input: { text: "Knock." } }))
      assert.ok(turn.prompt.some(([, text]) => text.includes("Keep the salt wind.")))
      assert.ok(turn.prompt.some(([, text]) => text === "Plain words."))
      assert.equal(turn.tools.length > 0, loop)
      assert.equal(turn.effort, "high") // the role sets none: the model's own

      const door = await h.asked(async () => (await h.post("narrate", call)).text())
      assert.deepEqual(door, turn)
      const roles = { settings, hats: [hat] }
      assert.deepEqual(await h.asked(() => narrate({ ...call, model: h.model, roles })), turn)

      const preview = h.lib.preview({ facet: "card", cardId: card.id, input: { text: "Knock." } })
      assert.deepEqual(document(preview.messages), turn.prompt)
      assert.deepEqual(
        [preview.connection.execution, preview.connection.effort],
        [loop ? "agent" : "direct", turn.effort],
      )
      const offline = compileNarratePrompt({ ...asks, roles })
      assert.deepEqual(document(offline.messages), turn.prompt)
      assert.deepEqual(
        [offline.execution, offline.capabilities],
        [preview.connection.execution, preview.connection.capabilities],
      )
    } finally {
      await h.close()
    }
  }
})

test("a card's companion is one role through a story, a capability alone and the offline compiler", async () => {
  const arbiter: AgentDefinition = {
    id: "arbiter",
    name: "Arbiter",
    description: "Speaks for the witness.",
    knowledge: [],
    capabilities: [],
    works: {
      product: {
        prompt: {
          parts: [
            { kind: "literal", role: "system", zone: "static", text: "Only the witness may speak." },
            { kind: "input", slot: "scene" },
            { kind: "additions" },
            { kind: "hat", slot: "review.head" },
            { kind: "input", slot: "task" },
          ],
        },
        packs: [],
        completion: { kind: "json" },
        cadence: "oneshot",
        budget: {},
      },
    },
  }
  const witness = { id: ProductId.make("witness"), text: "A witness statement.", agentRef: "arbiter" }
  const card: Card = {
    ...plain,
    agents: [arbiter],
    theaters: [witness],
    pipeline: { lookup: false, polish: false, record: false, offstage: false },
  }
  const settings: Record<string, AgentDelta> = {
    [`card:${card.id}:arbiter`]: { works: { product: { hat: worn, userAdditions: "In verse.", effort: "low" } } },
  }
  const h = host(card, settings, "Only the witness")
  try {
    const turn = await h.asked(() => h.play({ kind: "advance", prose: "He turned." }))
    assert.deepEqual(
      turn.prompt.map(
        ([, text]) => /Only the witness|He turned|In verse|Read closely|A witness statement/.exec(text)?.[0],
      ),
      ["Only the witness", "He turned", "In verse", "Read closely", "A witness statement"],
    )
    assert.equal(turn.effort, "low")
    const input = {
      theater: witness,
      cardId: card.id,
      mode: "auto" as const,
      scene: { kind: "prose" as const, prose: "He turned." },
      context: { state: {} },
    }
    const door = await h.asked(async () => {
      const res = await h.post("theater.generate", input)
      assert.deepEqual(await res.json(), { witness: "I saw it." })
    })
    assert.deepEqual(door, turn)
    const roles = { settings, hats: [hat], card: { id: card.id, agents: [arbiter] } }
    assert.deepEqual(await h.asked(() => theater({ ...input, model: h.model, roles })), turn)
    const offline = compileOffstagePrompt({ stage: "theater", input, roles })
    assert.deepEqual(document(offline.messages), turn.prompt)
    assert.equal(offline.effort, turn.effort)
  } finally {
    await h.close()
  }
})

test("a door's named model picks the model alone: the work keeps its own Hat and effort", async () => {
  type Body = { model?: string; reasoning_effort?: string; messages: unknown }
  const bodies: Body[] = []
  const relay = Bun.serve({
    port: 0,
    fetch: async (req) => {
      bodies.push((await req.json()) as Body)
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ id: "c", created: 0, model: "m", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      return new Response(
        chunk({ role: "assistant", content: "It rang." }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
        {
          headers: { "content-type": "text/event-stream" },
        },
      )
    },
  })
  const data = open(":memory:")
  const { lib, handler } = tavern({ data })
  try {
    data.hats.put(hat)
    lib.providers.put({
      id: ProviderId.make("relay"),
      name: "Relay",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: relay.url.origin } },
      secret: lib.secrets.add({ name: "K", value: "mock-relay-key" }).id,
      models: [{ id: ModelId.make("own") }, { id: ModelId.make("named") }],
    })
    const model = { provider: ProviderId.make("relay"), model: ModelId.make("own") }
    lib.agents.set(NARRATOR, { works: { narrate: { model, hat: worn, effort: "medium" }, polish: { effort: "low" } } })
    const call = JSON.stringify({ card: plain, rows: {}, turns: [], notes: [], input: { text: "Knock." } })
    for (const query of ["", "?provider=relay&model=named"]) {
      const url = `http://127.0.0.1:7777/capabilities/narrate${query}`
      assert.match(await (await handler(new Request(url, { method: "POST", body: call }))).text(), /It rang\./)
    }
    const [{ model: own, ...asked }, { model: named, ...picked }] = bodies
    assert.deepEqual([own, named, asked.reasoning_effort], ["own", "named", "medium"])
    assert.deepEqual(picked, asked)
    assert.match(JSON.stringify(asked.messages), /Plain words\./)
  } finally {
    await relay.stop(true)
    await Effect.runPromise(lib.close)
    data.close()
  }
})
