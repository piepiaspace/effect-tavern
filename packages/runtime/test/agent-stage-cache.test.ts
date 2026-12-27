// AgentCore on the Anthropic wire, its cache read off the request bodies (#348/#379): an offstage-shaped document
// driven 8 steps against the Anthropic cache double. Every step after the first carries rolling breakpoints via
// `cache.ts` `markLoopBreakpoints`; the last step reads the whole prefix and writes none; `oneshot` and `off` write none.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { Effect, Schema } from "effect"
import { CallCadenceRef, zoned, type CacheMode, type CallCadence } from "@effect-tavern/provider/src/cache.ts"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import { bind } from "@effect-tavern/provider/src/connection.ts"
import { loopTool } from "@effect-tavern/provider/src/tools.ts"
import { anthropicCacheDouble, blocksOf, breakpointsOf } from "../../provider/test/anthropic-cache-double.ts"
import { providerStep, runAgent, type AgentEvent } from "../src/agent-core/index.ts"
import { openHandle, resolveAgents, type PreparedInvocation } from "../src/agents/index.ts"
import { agentTools } from "../src/pipeline/agent-call.ts"

const STEPS = 8
const reference = Array.from(
  { length: 600 },
  (_, i) => `Scene ${i + 1}: the tide rose over the pier and she counted the exits.`,
).join("\n")
const document: Message[] = [
  zoned({ role: "system", content: "You are the stage manager of an interactive story." }, "static"),
  { role: "system", content: `<reference>\n${reference}\n</reference>` },
  { role: "user", content: "<input>Look around.</input>\n\nProbe what you need, then finish." },
]

const runLoop = (cadence: CallCadence, cache?: CacheMode, invocation?: PreparedInvocation) => {
  const wire = anthropicCacheDouble((_body, i) => ({
    content: [
      i < STEPS - 1
        ? { type: "tool_use", id: `probe_${i}`, name: "probe", input: { key: `k${i}` } }
        : { type: "tool_use", id: "finish_0", name: "finish", input: { summary: "done" } },
    ],
    stop: "tool_use",
  }))
  const model = bind(
    {
      id: "a",
      format: "anthropic",
      endpoint: { url: "https://api.example", resolution: "format-default" },
      credential: { type: "api_key", key: "k" },
      model: "claude-sonnet-5",
      ...(cache && { cache }),
    },
    { fetch: wire.fetch },
  )
  const stepEnds: Array<Extract<AgentEvent, { kind: "step-end" }>> = []
  return Effect.runPromise(
    runAgent({
      snapshot: {
        task: "stage-cache",
        model,
        messages: document,
        tools: agentTools({
          probe: {
            ...loopTool(Schema.Struct({ key: Schema.String }), "Probe a key", async ({ key }) => ({
              ok: true,
              value: `${key}: ${"the lamp by the door is lit; ".repeat(12)}`,
            })),
            probe: true,
          },
          finish: loopTool(Schema.Struct({ summary: Schema.String }), "Finish", async ({ summary }) => ({
            ok: true,
            value: summary,
          })),
        }),
        call: { effort: "off" },
        cacheKey: { toolChoice: "auto", effort: "off" },
        completion: { kind: "tool", tool: "finish", explorationSteps: STEPS - 1 },
        budget: { maxSteps: STEPS },
      },
      step: providerStep,
      onEvent: (event) => {
        if (event.kind === "step-end") stepEnds.push(event)
      },
    }).pipe((loop) => (invocation ? invocation.run(loop) : loop), Effect.provideService(CallCadenceRef, cadence)),
  ).then((out) => ({ out, stepEnds, ...wire }))
}

for (const [cadence, cache] of [
  ["burst", undefined],
  ["session", undefined],
  ["session", "1h"],
] as const)
  test(`a ${cadence} loop${cache ? ` (${cache})` : ""}: every step reads the prefix the step before wrote`, async () => {
    const { out, stepEnds, bodies, usages } = await runLoop(cadence, cache)
    assert.equal(out.status, "completed")
    assert.equal(bodies.length, STEPS)
    for (let n = 1; n < STEPS; n++) {
      const sentBefore = blocksOf(bodies[n - 1]).length
      const marks = breakpointsOf(bodies[n])
      assert.ok(
        marks.some((m) => m.at >= sentBefore - 1),
        `step ${n}: breakpoints at ${marks.map((m) => m.at).join(",")}, the step before sent ${sentBefore} blocks`,
      )
      assert.ok(usages[n].cacheRead > 0, `step ${n}: ${JSON.stringify(usages[n])}`)
      assert.ok(usages[n].input < 400, `step ${n}: ${JSON.stringify(usages[n])}`)
      assert.equal(stepEnds[n]?.result.usage.cacheRead, usages[n].cacheRead)
    }
    const last = STEPS - 1
    const whole = (u: (typeof usages)[number]) => u.input + u.cacheRead + u.cacheWrite
    for (let n = 0; n < last; n++) assert.ok(usages[n].cacheWrite > 0, `step ${n}: ${JSON.stringify(usages[n])}`)
    assert.equal(usages[last].cacheRead, whole(usages[last - 1]), JSON.stringify(usages.slice(-2)))
    assert.equal(usages[last].cacheWrite, 0)
    const sentBefore = blocksOf(bodies[last - 1]).length
    assert.ok(breakpointsOf(bodies[last]).every((m) => m.at < sentBefore))
    assert.deepEqual(bodies[last].tools, bodies[0].tools)
    const ttls = breakpointsOf(bodies[STEPS - 1]).map((m) => m.ttl)
    assert.deepEqual(ttls[0], cadence === "session" && cache === "1h" ? "1h" : "5m")
    assert.ok(ttls.slice(1).every((t) => t === "5m"))
  })

test("the double misses as the vendor does: a tool changed misses everything, a tool_choice changed only the messages", async () => {
  const { fetch, usages } = anthropicCacheDouble(() => ({ content: [{ type: "text", text: "ok" }], stop: "end_turn" }))
  const mark = { type: "ephemeral" }
  const body = (tools: object[], toolChoice?: object) => ({
    model: "claude-sonnet-5",
    tools,
    ...(toolChoice && { tool_choice: toolChoice }),
    system: [{ type: "text", text: reference, cache_control: mark }],
    messages: [{ role: "user", content: [{ type: "text", text: reference, cache_control: mark }] }],
  })
  const tool = (name: string) => ({ name, description: name, input_schema: { type: "object" } })
  for (const b of [
    body([tool("probe"), tool("finish")]),
    body([tool("probe"), tool("finish")]),
    body([tool("probe"), tool("finish")], { type: "none" }),
    body([tool("finish")]),
  ])
    await fetch("https://api.example", { method: "POST", body: JSON.stringify(b) })
  const [first, same, choice, dropped] = usages
  assert.equal(first.cacheRead, 0)
  assert.equal(same.cacheWrite, 0)
  assert.ok(choice.cacheRead > 0 && choice.cacheRead < same.cacheRead && choice.cacheWrite > 0)
  assert.equal(dropped.cacheRead, 0)
})

test("an agent loop inside a one-shot caller writes reusable breakpoints unless the connection disables them", async () => {
  const invocation = openHandle(resolveAgents({})["builtin:author"]).prepare("chat")
  const { out, bodies, usages } = await runLoop("oneshot", undefined, invocation)
  assert.equal(out.status, "completed")
  assert.equal(bodies.length, STEPS)
  assert.ok(usages.slice(1).every((usage) => usage.cacheRead > 0))
  const off = await runLoop("oneshot", "off", invocation)
  for (const body of off.bodies) assert.doesNotMatch(JSON.stringify(body), /cache_control/)
})

test("a raw oneshot loop writes no breakpoint", async () => {
  const { out, bodies, usages } = await runLoop("oneshot")
  assert.equal(out.status, "completed")
  assert.equal(bodies.length, STEPS)
  for (const body of bodies) assert.doesNotMatch(JSON.stringify(body), /cache_control/)
  assert.ok(usages.every((u) => u.cacheRead === 0 && u.cacheWrite === 0))
})

test("the connection's off beats a burst", async () => {
  const { bodies } = await runLoop("burst", "off")
  for (const body of bodies) assert.doesNotMatch(JSON.stringify(body), /cache_control/)
})
