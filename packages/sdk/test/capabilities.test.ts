// Each capability alone, as an SDK caller holds it: JSON in, JSON out, no story; on the caller's model in process, or
// on a tavern over the wire (here a fetch the test answers), the same call either way.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake } from "@effect-tavern/provider"
import { CapabilityError, tavern, type Tavern } from "@effect-tavern/sdk"
import { compileAgentPrompt, runAgent } from "@effect-tavern/sdk/agent"
import { consolidateDream, createContextEngine, inMemoryContextPort, lookup } from "@effect-tavern/sdk/context"
import { narrate, narrateStream } from "@effect-tavern/sdk/narrate"
import { polish } from "@effect-tavern/sdk/polish"
import { compileNarratePrompt, compileOffstagePrompt } from "@effect-tavern/sdk/prompt"
import { divert, judgeTheaters, record, theater } from "@effect-tavern/sdk/record"
import { createStorySession } from "@effect-tavern/sdk/story"
import { act, holds, patch, story } from "@effect-tavern/sdk/world"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import { ResourceId } from "@effect-tavern/runtime/src/ids.ts"
import { chat } from "../../runtime/test/cards/index.ts"
import { refusal } from "./support.ts"

const stateSpec = {
  schema: { type: "object", properties: { hp: { type: "integer", minimum: 0 } }, required: ["hp"] },
  initial: { hp: 3 },
}

test("the world engine checks a condition and a player's edit with no model and no story", async () => {
  assert.deepEqual(holds({ stateSpec, state: { hp: 0 }, when: { path: "state.hp", op: "lte", value: 0 } }), {
    holds: true,
  })
  assert.deepEqual(patch({ stateSpec, state: { hp: 3 }, patches: [{ op: "replace", path: "/hp", value: 1 }] }), {
    state: { hp: 1 },
    derived: {},
  })
  assert.equal(
    (await refusal(() => patch({ stateSpec, state: { hp: 3 }, patches: [{ op: "replace", path: "/mp", value: 1 }] })))
      .code,
    "rejected",
  )
  // an act needs the card's code, and the code needs a sandbox the caller provides
  const action = { type: "rest" }
  assert.equal((await refusal(() => act({ stateSpec, state: { hp: 3 }, action, node: 0 }))).code, "rejected")
  const code = "export function act(state) { return { state } }"
  assert.equal(
    (await refusal(() => act({ stateSpec, logic: code, state: { hp: 3 }, action, node: 0 }))).code,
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
  const out = await lookup({
    card,
    turns: [{ id: 0, input: "", prose: "The hall is quiet." }],
    input: { text: "read", invoke: [ResourceId.make("card:guide")] },
    model: fake(() => {
      asked++
      return { text: "{}" }
    }),
  })
  assert.deepEqual(
    out.deliveries.map((d) => [d.resourceId, d.text]),
    [["card:guide", "GUIDE ONE"]],
  )
  assert.deepEqual(out.recalledNotes, [])
  assert.equal(asked, 0) // nothing to look up beyond the invoked: no model asked
  const none = lookup({
    card,
    input: { text: "read", invoke: [ResourceId.make("card:none")] },
    model: fake(() => ({ text: "{}" })),
  })
  assert.equal((await refusal(none)).code, "rejected")
})

test("polish takes an app's own prose", async () => {
  // a model fault reaches the caller as a CapabilityError naming the capability
  const failed = await refusal(
    polish({
      prose: `${"雨".repeat(240)}。他的指节攥得发白。`,
      lexicon: [{ id: "k", pattern: "指节.{0,18}?白" }],
      model: fake(() => ({ text: "not json" })),
    }),
  )
  assert.equal(failed.capability, "polish")
  assert.equal(failed.code, "model-fault")
})

/** A tavern the test answers: every request it is sent, and the JSON it answers each door with. */
const answering = (answer: (door: string) => Response) => {
  const sent: { door: string; query: string; body: unknown }[] = []
  const t = tavern("http://tavern.test/", {
    provider: "vendor",
    model: "main",
    fetch: async (input, init) => {
      const url = new URL(input)
      const door = url.pathname.replace(/^\/api\/capabilities\//, "")
      sent.push({ door, query: url.search, body: JSON.parse(init.body as string) })
      return answer(door)
    },
  })
  return { t, sent }
}

const sse = (...frames: unknown[]) =>
  new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "event: end\ndata: {}\n\n", {
    headers: { "content-type": "text/event-stream" },
  })

test("every door is a call of the SDK on a tavern, which sends the call's input alone", async () => {
  const { t, sent } = answering((door) =>
    door === "narrate" || door === "agent.run"
      ? sse({ kind: "output", output: { kind: "prose", parts: [] } })
      : Response.json({}),
  )
  /** A call's input as the tavern reads it: what it is does not matter here, only where it goes. */
  const on = <I>(): I => ({ tavern: t, model: t, card: chat, input: { text: "x" } }) as unknown as I
  await act(on<Parameters<typeof act>[0]>())
  await patch(on<Parameters<typeof patch>[0]>())
  await holds(on<Parameters<typeof holds>[0]>())
  await story(on<Parameters<typeof story>[0]>())
  await compileNarratePrompt(on<Parameters<typeof compileNarratePrompt>[0]>())
  await compileOffstagePrompt(on<Parameters<typeof compileOffstagePrompt>[0]>())
  await lookup(on<Parameters<typeof lookup>[0]>())
  await narrate(on<Parameters<typeof narrate>[0]>())
  await polish(on<Parameters<typeof polish>[0]>())
  await record(on<Parameters<typeof record>[0]>())
  await theater(on<Parameters<typeof theater>[0]>())
  await judgeTheaters(on<Parameters<typeof judgeTheaters>[0]>())
  await divert(on<Parameters<typeof divert>[0]>())
  await consolidateDream(on<Parameters<typeof consolidateDream>[0]>())
  await compileAgentPrompt(on<Parameters<typeof compileAgentPrompt>[0] & { tavern: Tavern }>())
  await runAgent(on<Parameters<typeof runAgent>[0]>())
  // The SDK still exposes the complete world engine and polish, alongside the deferred compilers and model calls.
  const faced = catalog.filter((op) => op.tier === "deferred" || op.name.startsWith("world.")).map((op) => op.name)
  assert.deepEqual(
    [...new Set(sent.map((s) => s.door))].sort((a, b) => a.localeCompare(b)),
    faced.sort((a, b) => a.localeCompare(b)),
  )
  for (const s of sent) {
    assert.equal(s.query, "?provider=vendor&model=main")
    assert.deepEqual(s.body, { card: JSON.parse(JSON.stringify(chat)), input: { text: "x" } })
  }
})

test("a call's cadence travels to the tavern with it; a compiled handle stays in process", async () => {
  const { t, sent } = answering(() => Response.json({}))
  await polish({ prose: "Calm.", model: t, cadence: "session" })
  assert.equal(sent[0]?.query, "?cadence=session&provider=vendor&model=main")
  const compiled = { bakePatch: () => [] } as unknown as Parameters<typeof record>[0]["stateSpec"]
  const kept = await refusal(
    record({ stateSpec: compiled, priorState: {}, scene: { kind: "facts", facts: "x" }, model: t }),
  )
  assert.equal(kept.code, "rejected")
  assert.equal(sent.length, 1)
})

test("a tavern's refusal is the capability's own failure; no tavern answering is unreachable", async () => {
  const input = { prose: "Calm." }
  const faulted = answering(() =>
    Response.json(
      { code: "model-fault", message: "the model wrote no JSON", capability: "polish", status: 502 },
      { status: 400 },
    ),
  )
  const fault = await refusal(polish({ ...input, model: faulted.t }))
  assert.deepEqual([fault.capability, fault.code, fault.message], ["polish", "model-fault", "the model wrote no JSON"])
  // the status the tavern read off the provider stands, not the tavern's own answer's
  assert.equal((fault.fault as { status: number }).status, 502)
  const limited = answering(() =>
    Response.json(
      { code: "model-fault", message: "slow down", capability: "polish", status: 429, fault: "upstream" },
      { status: 502 },
    ),
  )
  const slow = await refusal(polish({ ...input, model: limited.t }))
  assert.deepEqual(slow.fault, { code: "upstream", message: "slow down", status: 429 })
  const busy = answering(() => Response.json({ code: "no-model", message: "no provider" }, { status: 400 }))
  assert.equal((await refusal(polish({ ...input, model: busy.t }))).code, "no-model")
  const gateway = answering(() => new Response("<html>Bad Gateway</html>", { status: 502 }))
  assert.equal((await refusal(polish({ ...input, model: gateway.t }))).code, "unreachable")
  const nowhere: Tavern = tavern("http://tavern.test", {
    fetch: () => Promise.reject(new TypeError("fetch failed")),
  })
  const gone = await refusal(polish({ ...input, model: nowhere }))
  assert.ok(gone instanceof CapabilityError)
  assert.equal(gone.code, "unreachable")
  // a narration's error frame ends its stream as the capability's failure, after the prose it wrote
  const broke = answering(() =>
    sse(
      { kind: "delta", part: { type: "text", text: "Rain" } },
      { kind: "error", code: "model-fault", message: "cut" },
    ),
  )
  const frames: unknown[] = []
  const stream = async () => {
    for await (const f of narrateStream({ card: chat, input: { text: "x" }, model: broke.t })) frames.push(f)
  }
  assert.equal((await refusal(stream())).code, "model-fault")
  assert.deepEqual(frames, [{ kind: "delta", part: { type: "text", text: "Rain" } }])
})

test("a story's stream cut before its end says so as its last event", async () => {
  const on = tavern("http://tavern.test", { fetch: async () => new Response('data: {"kind":"stage"}\n\n') })
  const session = await createStorySession({ tavern: on, story: 1 })
  const events = []
  for await (const e of session.execute({ kind: "advance", input: { text: "x" } })) events.push(e)
  assert.deepEqual(
    events.map((e) => (e.kind === "error" ? e.code : e.kind)),
    ["stage", "unreachable"],
  )
})

test("a tavern's provider and model are named together", () => {
  assert.throws(() => tavern("http://tavern.test", { provider: "p" }), TypeError)
})

test("P1-5: StandaloneContextEngine round-trips chronicle & boundary through toJSON -> reopen -> retrieve -> compileNarratePrompt", async () => {
  const model = fake((call) => {
    const prompt = JSON.stringify(call.prompt)
    if (prompt.includes("<turns>")) {
      return {
        text: JSON.stringify({
          chronicle: [{ text: "They swore an oath by the lighthouse.", turnRefs: [0] }],
        }),
      }
    }
    return { text: JSON.stringify({ deliver: [], recallNotes: [] }) }
  })

  const port = inMemoryContextPort([
    { id: 0, input: "Swear the oath.", prose: "By the lighthouse fire, I will stay." },
    { id: 1, boundary: "chapter", prose: "Chapter 2 dawns." },
  ])
  const engine = createContextEngine({ port, model })
  const consolidated = await engine.consolidate(0)
  assert.deepEqual(consolidated.chronicle, [{ text: "They swore an oath by the lighthouse.", turnRefs: [0] }])

  // Serialize to JSON and reopen in a fresh MemoryStore
  const saved = port.toJSON()
  const reopened = inMemoryContextPort(saved)
  assert.deepEqual(
    reopened.readBranch(1).map((t) => [t.id, t.boundary, t.chronicle?.length ?? 0]),
    [
      [0, undefined, 1],
      [1, "chapter", 0],
    ],
  )

  const reopenedEngine = createContextEngine({ port: reopened, model })
  const budget = { ceiling: 64_000 }
  const found = await reopenedEngine.retrieve(1, {
    card: chat,
    budget,
    input: { text: "What did we swear?" },
  })
  const compiled = compileNarratePrompt({
    card: chat,
    turns: reopened.toJSON().nodes.map(({ parent: _p, noteOps: _n, dreamt: _d, ...t }) => t),
    budget,
    told: found.deliveries,
    recalledNotes: found.recalledNotes,
    recalledHistory: found.recalledHistory,
    input: { text: "What did we swear?" },
    wire: { format: "anthropic" },
  })
  const joined = compiled.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")
  assert.match(joined, /<chronicle>[\s\S]*They swore an oath by the lighthouse\.[\s\S]*<\/chronicle>/)
  assert.doesNotMatch(joined, /By the lighthouse fire, I will stay\./)
})
