import { it } from "@effect/vitest"
import { fake, fakeText } from "@effect-tavern/provider"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { BUILTIN_AGENTS, cardAgents, openHandle, resolveAgents, type AgentDefinition } from "../src/agents/index.ts"
import { observeInput } from "../src/capabilities/observation.ts"
import { decodeCard } from "../src/card.ts"
import { createOffstageHost } from "../src/context-engine/host.ts"
import { hostApi } from "../src/context-engine/prompts.ts"
import { bunRunCodeModeEffect } from "../support/sandbox.ts"
import { storyExecution } from "../src/pipeline/plans.ts"
import { makeSession, outcome } from "../src/session.ts"
import { stageTools } from "../src/stage-tools/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const worldkeeper = resolveAgents({})["builtin:worldkeeper"].definition
const arbiter: AgentDefinition = {
  ...worldkeeper,
  id: "arbiter",
  name: "Arbiter",
  capabilities: worldkeeper.capabilities.filter((p) => p.enabled !== "required"),
  works: {
    product: {
      ...worldkeeper.works.product,
      prompt: {
        parts: [
          { kind: "literal", role: "system", zone: "static", text: "Only the witness may speak." },
          ...worldkeeper.works.product.prompt.parts,
        ],
      },
    },
  },
}
const side = { id: "witness", text: "A witness statement.", agentRef: "arbiter" }

it("companion declarations round-trip and reject a duplicate, a followed role and non-product references", () => {
  const card = { ...chat, agents: [arbiter], theaters: [side] }
  assert.deepEqual(decodeCard(JSON.parse(JSON.stringify(card))).agents, [arbiter])
  assert.throws(() => decodeCard({ ...card, agents: [arbiter, arbiter] }), /Duplicate companion/)
  assert.throws(() => decodeCard({ ...card, agents: [{ ...arbiter, follows: worldkeeper.id }] }), /follows/)
  for (const agentRef of ["missing", "card:another:arbiter", "builtin:narrator"])
    assert.throws(() => decodeCard({ ...card, theaters: [{ ...side, agentRef }] }), /no product work/)
})

it.effect("product calls retain record on the wire while selecting Worldkeeper, Sweep or a card role", () =>
  Effect.gen(function* () {
    const card = decodeCard({
      ...chat,
      pipeline: { record: false, offstage: false },
      agents: [arbiter],
      theaters: [
        side,
        { id: "aside", text: "A quiet aside." },
        { id: "note", text: "A brief note.", agentRef: "builtin:sweep" },
      ],
    })
    const companionId = `card:${card.id}:arbiter`
    const agents = resolveAgents(
      {
        "builtin:worldkeeper": { works: { product: { userAdditions: "Worldkeeper instruction" } } },
        "builtin:sweep": { works: { product: { userAdditions: "Sweep instruction" } } },
        [companionId]: { works: { product: { userAdditions: "Companion instruction" } } },
      },
      [...BUILTIN_AGENTS, ...cardAgents(card.id, card.agents!)],
    )
    const calls = new Map<string, string>()
    const session = makeSession({
      card,
      rows: () => ({}),
      agents: () => agents,
      model: (phase, _, task, ref) =>
        fake((o) => {
          const doc = readStage(o)
          assert.equal(phase, "record")
          assert.equal(doc.phase, "record")
          assert.equal(task, "product")
          calls.set(ref ?? worldkeeper.id, o.prompt.map(fakeText).join("\n"))
          return defaultAnswer(doc, { witness: "yes", aside: "wait", note: "now" })
        }),
    })
    const turn = yield* outcome(session.perform({ kind: "advance", prose: "He turned." }))
    assert.deepEqual(turn.theaters, { witness: "yes", aside: "wait", note: "now" })
    assert.equal(calls.size, 3)
    assert.match(calls.get(worldkeeper.id)!, /Worldkeeper instruction/)
    assert.match(calls.get("builtin:sweep")!, /Sweep instruction/)
    assert.match(calls.get(companionId)!, /Only the witness may speak\.[\s\S]+Companion instruction/)
    assert.doesNotMatch(calls.get(companionId)!, /Worldkeeper instruction/)
  }),
)

it("host grants restrict native probes, QuickJS bridges, sync state and the advertised API together", () => {
  const role = resolveAgents({}, [{ ...worldkeeper, id: "reader" }]).reader
  const { capabilities } = openHandle(role, { capabilities: new Set(["history", "sandbox"]) }).prepare("lookup")
  const view = observeInput({ turns: [], notes: [] }, { state: { secret: "private" }, derived: { gate: 12 } })
  const host = createOffstageHost({ view, capabilities })
  assert.ok(view.state && view.notes && view.history)
  assert.equal(host.snapshot, undefined)
  assert.ok(host.tools["history.search"])
  assert.ok(Object.keys(host.tools).every((k) => k.startsWith("history.")))
  assert.deepEqual(Object.keys(stageTools("lookup", view, capabilities)).sort(), ["history_read", "history_search"])
  const api = hostApi("lookup", { state: true, history: true, notes: true }, capabilities)!
  assert.match(api, /history/)
  assert.doesNotMatch(api, /host\.(?:state|lore|notes|decide)/)
})

it("tool availability and role packs select the protocol independently for each work", () => {
  const agents = resolveAgents({ "builtin:narrator": { packs: { narrate: true } } })
  assert.deepEqual(storyExecution({ tools: () => true, sandbox: true, agents }), {
    lookup: "agent",
    narrate: "agent",
    record: "agent",
    polish: "direct",
    theater: "direct",
    dream: "agent",
  })
  const asked: string[] = []
  const tools = (stage: string) => (asked.push(stage), stage === "dream")
  assert.deepEqual(storyExecution({ tools, sandbox: false }), {
    lookup: "direct",
    narrate: "direct",
    record: "direct",
    polish: "direct",
    theater: "direct",
    dream: "agent", // it reads notes with its own tools; no sandbox is needed
  })
  assert.deepEqual(
    asked.toSorted(),
    ["dream", "lookup", "record"],
    "a model is asked about only where a role would loop",
  )
  // prose written in a loop is not the prose of one request: without tools it stays a loop, for its caller to refuse
  assert.equal(storyExecution({ tools: () => false, sandbox: true, agents }).narrate, "agent")
})

const state = {
  schema: {
    type: "object",
    properties: { sail: { type: "string" }, secret: { type: "string", "x-hidden": true } },
    required: ["sail", "secret"],
  },
  initial: { sail: "whole", secret: "the captain lied" },
}
it.effect("record hides the same values in both protocols and checks a sparse draft before committing", () =>
  Effect.forEach(
    [true, false],
    (tools) =>
      Effect.gen(function* () {
        const requests: string[] = []
        const draft = { state: { sail: "torn" } }
        const model = fake((o) => {
          requests.push(JSON.stringify(o.prompt))
          if (!tools) return { text: JSON.stringify(draft) }
          if (requests.length === 1) {
            const probe = o.tools?.find((t) => t.name === "state_validate")
            assert.ok(probe)
            assert.doesNotMatch(JSON.stringify(probe), /"sail"/)
            return { text: "", toolCalls: [{ name: "state_validate", input: { state: { sail: 123 } } }] }
          }
          if (requests.length === 2) return { text: "", toolCalls: [{ name: "state_validate", input: draft }] }
          return { text: "", toolCalls: [{ name: "commit", input: draft }] }
        })
        const session = makeSession({
          card: { ...chat, state, pipeline: { record: true, offstage: false } },
          rows: () => ({}),
          model: () => ({ ...model, tools }),
        })
        const turn = yield* outcome(session.perform({ kind: "advance", prose: "The sail tore." }))
        assert.equal(turn.frozenPlan?.record, tools ? "agent" : "direct")
        assert.equal(requests.length, tools ? 3 : 1)
        assert.doesNotMatch(requests.join(""), /the captain lied/)
        assert.match(requests[0], /whole/)
        if (tools) {
          assert.match(requests[1], /invalid_commit/)
          assert.match(requests[2], /valid/)
        }
        assert.equal(turn.stages?.record?.status, "committed")
        assert.deepEqual(session.node(turn.id).state, { ...state.initial, sail: "torn" })
      }),
    { discard: true },
  ),
)

it.effect("a stateless card skips even the record model binding", () =>
  Effect.gen(function* () {
    const { state: _state, ...card } = chat
    const bound: string[] = []
    const session = makeSession({
      card,
      rows: () => ({}),
      model: (phase) => {
        bound.push(phase)
        return fake((o) => defaultAnswer(readStage(o)))
      },
    })
    const turn = yield* outcome(session.perform({ kind: "advance", prose: "The wind dies." }))
    assert.equal(turn.record, undefined)
    assert.ok(!bound.includes("record"))
  }),
)

it.effect("a Record script is told of the state, and may commit it, only where the state is mounted", () =>
  Effect.forEach(
    [["sandbox"], ["sandbox", "history"], ["sandbox", "state"]] as const,
    (kinds) =>
      Effect.gen(function* () {
        const requests: { prompt: string; script: string }[] = []
        const session = makeSession({
          card: { ...chat, state, pipeline: { record: true, offstage: false } },
          rows: () => ({}),
          runCodeModeEffect: bunRunCodeModeEffect,
          agents: () =>
            resolveAgents(
              {},
              BUILTIN_AGENTS.map((d) =>
                d.id === worldkeeper.id
                  ? {
                      ...d,
                      capabilities: d.capabilities.map((pack) =>
                        pack.id === "settlement" ? { ...pack, capabilities: kinds.map((kind) => ({ kind })) } : pack,
                      ),
                    }
                  : d,
              ),
            ),
          model: () =>
            fake((o) => {
              requests.push({
                prompt: o.prompt.map(fakeText).join("\n"),
                script: JSON.stringify(o.tools?.find((x) => x.name === "code_run")),
              })
              return { text: "", toolCalls: [{ name: "commit", input: { state: { sail: "torn" } } }] }
            }),
        })
        const turn = yield* outcome(session.perform({ kind: "advance", prose: "The sail tore." }))
        assert.equal(turn.stages?.record?.status, "committed")
        const [{ prompt, script }] = requests
        const mounted = (kinds as readonly string[]).includes("state")
        assert.equal(/host\.state\.get/.test(prompt), mounted)
        assert.equal(/namespace state/.test(prompt), mounted)
        assert.equal(/<host_api>/.test(prompt), kinds.length > 1)
        assert.equal(/commit\W+, value|to validate and finish/.test(script), mounted)
      }),
    { discard: true },
  ),
)
