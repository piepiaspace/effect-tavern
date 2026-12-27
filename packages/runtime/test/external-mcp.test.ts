import { it } from "@effect/vitest"
import { modelError } from "@effect-tavern/provider/src/fault.ts"
import type { LoopTool, ToolContext } from "@effect-tavern/provider/src/tools.ts"
import { Effect, Fiber, Schema } from "effect"

const runTool = (tool: LoopTool, input: unknown, context: ToolContext) => {
  const out = tool.execute(input, context)
  return Effect.isEffect(out) ? out : Effect.promise(() => out)
}
import { TestClock } from "effect/testing"
import assert from "node:assert/strict"
import { ExternalStageToolsRef, ModelRouter } from "../src/capabilities/env.ts"
import { verdictFor } from "../src/catalog/authorize.ts"
import { openHandle, resolveAgents } from "../src/agents/index.ts"
import { ChatSettings, ChatSettingsPatch } from "../src/chat.ts"
import { ExternalMcpId, foreignToolName, type ForeignTool } from "../src/external-mcp.ts"
import { foreignLoopTool, stageMounts } from "../src/external-tools.ts"
import { inlineToolRefs } from "../src/partial-json-schema.ts"
import { DEFAULT_FROZEN_PLAN, standingPlan } from "../src/plan.ts"
import { runCommittedAgentStage } from "../src/stage-execution.ts"

const id = ExternalMcpId.make("lab")
const tool: ForeignTool = {
  server: { id, name: "lab" },
  configRevision: "1",
  tool: { name: "echo", inputSchema: { type: "object" } },
  wire: "mcp__lab__echo",
  call: () => Effect.succeed({ value: "ok", mediaHashes: [] }),
}

it("rejects legacy per-chat mounts and checks live approval scope", () => {
  for (const schema of [ChatSettings, ChatSettingsPatch])
    assert.throws(() => Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })({ externalMcp: [id] }))
  assert.equal(verdictFor({ reachesOutside: true }, "readonly").verdict, "deny")
  for (const scope of ["workspace", "admin"] as const)
    assert.equal(verdictFor({ reachesOutside: true }, scope).verdict, "ask")
})

it("inlines draft-07 definitions through escaped pointers", () => {
  assert.deepEqual(
    inlineToolRefs({
      type: "object",
      properties: { a: { $ref: "#/definitions/a~1b" } },
      definitions: { "a/b": { type: "number" } },
    }),
    { type: "object", properties: { a: { type: "number" } } },
  )
})

it.prop(
  "foreignToolName stays <= 64 legal provider chars, deterministic, and collision-free in any batch",
  [
    ExternalMcpId,
    Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  ],
  ([server, rawTools]) => {
    const names = [...rawTools, "a.b", "a b", "a/b", `${rawTools[0]}${"x".repeat(80)}`]
    const taken = new Set<string>()
    for (const name of names) {
      const wire = foreignToolName(server, name, taken)
      assert.ok(wire.length <= 64, wire)
      assert.match(wire, /^[A-Za-z0-9_-]{1,64}$/)
      assert.ok(wire.startsWith(`mcp__${server}__`), wire)
      assert.equal(wire, foreignToolName(server, name, taken))
      assert.ok(!taken.has(wire), `collision: ${wire}`)
      taken.add(wire)
    }
  },
)

it.effect("approval can outlast the upstream timeout and a trusted tool needs no prompt", () =>
  Effect.gen(function* () {
    let asks = 0
    const execute = (f: ForeignTool) => {
      const selected = foreignLoopTool(f, "lease", {
        ports: {},
        authority: { kind: "scope", scope: Effect.succeed("admin") },
        approvals: {
          request: () => {
            asks++
            return Effect.sleep("121 seconds").pipe(Effect.as({ approved: true as const }))
          },
        },
      })
      return runTool(selected, {}, { step: 0, toolCallId: "id", signal: new AbortController().signal })
    }
    const fiber = yield* Effect.forkChild(execute(tool))
    yield* TestClock.adjust("121 seconds")
    assert.ok((yield* Fiber.join(fiber)).ok)
    assert.ok((yield* execute({ ...tool, server: { ...tool.server, trusted: true } })).ok)
    assert.equal(asks, 1)
  }),
)

it.effect("only lookup receives live, frozen external grants and SDK defaults stay empty", () =>
  Effect.gen(function* () {
    const initial = yield* ExternalStageToolsRef
    assert.deepEqual(initial, {})
    const unused = () => Effect.fail(modelError(new Error("unused")))
    const offered: string[][] = []
    const router = ModelRouter.of({
      modelFor: () => Effect.fail(modelError(new Error("unused")) as never),
      decision: unused,
      hasDecision: () => false,
      hat: () => undefined,
      object: unused,
      decide: unused,
      native: (_slot, _messages, options) =>
        Effect.gen(function* () {
          offered.push(Object.keys(options.tools))
          const res = yield* runTool(
            options.tools.commit,
            { ok: true },
            { step: 0, toolCallId: "commit", signal: new AbortController().signal },
          ).pipe(Effect.mapError(modelError))
          assert.ok(res.ok)
          return {
            status: "completed" as const,
            value: { committed: true },
            messages: [],
            steps: 1,
            trace: [],
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          }
        }),
    })
    const commitSchema = Schema.Struct({ ok: Schema.Boolean })
    const role = resolveAgents({ "builtin:worldkeeper": { externalMcp: [{ serverId: id, tools: ["echo"] }] } })[
      "builtin:worldkeeper"
    ]
    const runStage = (work: "lookup" | "product" | "record") =>
      runCommittedAgentStage({
        slot: work === "lookup" ? "lookup" : "record",
        invocation: openHandle(role).prepare(work, { execution: "agent" }),
        messages: () => [],
        tools: {},
        commitSchema,
        validateCommit: (value) => ({ ok: true, value }),
      }).pipe(Effect.provideService(ModelRouter, router))

    const mounts = stageMounts({ offer: () => [tool], release: () => {} })
    const plan = standingPlan({})
    assert.ok("stages" in plan)
    const { stages } = mounts.freeze(plan)
    assert.deepEqual(stages.externalMcp, [
      { serverId: id, stages: ["lookup"], tools: [tool.wire], configRevision: "1" },
    ])
    yield* mounts.withExternal(Effect.all([runStage("lookup"), runStage("product"), runStage("record")]), {}, stages)
    yield* mounts.withExternal(runStage("lookup"), {}, DEFAULT_FROZEN_PLAN)
    yield* Effect.forEach(
      [
        ["old", "lookup"],
        ["1", "theater"],
        ["1", "lookup"],
      ] as const,
      ([configRevision, stage]) =>
        mounts.withExternal(
          runStage("lookup"),
          {},
          {
            ...DEFAULT_FROZEN_PLAN,
            externalMcp: [{ serverId: id, stages: [stage], tools: [tool.wire], configRevision }],
          },
        ),
    )
    assert.deepEqual(offered, [
      [tool.wire, "commit"],
      ["commit"],
      ["commit"],
      ["commit"],
      ["commit"],
      ["commit"],
      [tool.wire, "commit"],
    ])
    const revoked = foreignLoopTool({ ...tool, available: () => false }, "lease")
    const result = yield* runTool(revoked, {}, { step: 0, toolCallId: "revoked", signal: new AbortController().signal })
    assert.equal(result.ok, false)
  }),
)
