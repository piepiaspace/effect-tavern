import { it } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import assert from "node:assert/strict"
import { runTool } from "@effect-tavern/provider/src/tools.ts"
import { ExternalMcpId, foreignToolName, type ForeignTool } from "../src/external-mcp.ts"
import { foreignLoopTool, stageMounts } from "../src/external-tools.ts"
import { applyChatSettingsPatch, storedChatSettings } from "../src/chat.ts"
import { inlineToolRefs } from "../src/partial-json-schema.ts"
import { ExternalStageToolsRef } from "../src/capabilities/env.ts"
import { DEFAULT_FROZEN_PLAN } from "../src/plan.ts"
import { verdictFor } from "../src/catalog/authorize.ts"

const id = ExternalMcpId.make("lab")
const tool: ForeignTool = {
  server: { id, name: "lab" },
  configRevision: "1",
  tool: { name: "echo", inputSchema: { type: "object" } },
  wire: "mcp__lab__echo",
  call: () => Effect.succeed({ value: "ok", mediaHashes: [] }),
}
it("normalizes Agent mounts in user order, removes them on reset and keeps Playground tool-free", () => {
  const other = ExternalMcpId.make("a")
  const settings = applyChatSettingsPatch({ mode: "agent" }, { externalMcp: [id, other, id] })
  assert.deepEqual(settings.externalMcp, [id, other])
  assert.deepEqual(applyChatSettingsPatch(settings, { externalMcp: [] }), { mode: "agent" })
  assert.deepEqual(storedChatSettings({ externalMcp: [id] }), {})
  assert.equal(verdictFor({ reachesOutside: true }, "readonly").verdict, "deny")
  for (const scope of ["workspace", "admin"] as const)
    assert.equal(verdictFor({ reachesOutside: true }, scope).verdict, "ask")
})
it("draft-07 definitions inline through escaped pointers, collisions and long names get stable wire names", () => {
  assert.deepEqual(
    inlineToolRefs({
      type: "object",
      properties: { a: { $ref: "#/definitions/a~1b" } },
      definitions: { "a/b": { type: "number" } },
    }),
    { type: "object", properties: { a: { type: "number" } } },
  )
  const taken = new Set([foreignToolName(id, "a.b")])
  const wire = foreignToolName(id, "a b", taken)
  assert.ok(!taken.has(wire))
  assert.equal(wire, foreignToolName(id, "a b", taken))
  taken.add(wire)
  assert.ok(!taken.has(foreignToolName(id, "a b", taken)))
  assert.equal(foreignToolName(id, "a".repeat(80)).length, 64)
})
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
      assert.equal(selected.timeoutMs, undefined)
      return runTool(selected, {}, { step: 0, toolCallId: "id", signal: new AbortController().signal })
    }
    const fiber = yield* Effect.forkChild(execute(tool))
    yield* TestClock.adjust("121 seconds")
    assert.ok((yield* Fiber.join(fiber)).ok)
    assert.ok((yield* execute({ ...tool, server: { ...tool.server, trusted: true } })).ok)
    assert.equal(asks, 1)
  }),
)
it.effect("theater and record have separate grants despite sharing a model slot, SDK defaults stay empty", () =>
  Effect.gen(function* () {
    const initial = yield* ExternalStageToolsRef
    assert.ok(Object.isFrozen(initial))
    assert.deepEqual(initial, {})
    const mounts = stageMounts({ offer: () => [tool], release: () => {} }, () => ({
      externalMcp: [{ serverId: id, stages: ["theater"] }],
    }))
    const set = yield* mounts.withExternal(Effect.service(ExternalStageToolsRef), {})
    assert.deepEqual(Object.keys(set.theater ?? {}), [tool.wire])
    assert.deepEqual(Object.keys(set.record ?? {}), [])
    const changed = yield* mounts.withExternal(
      Effect.service(ExternalStageToolsRef),
      {},
      {
        ...DEFAULT_FROZEN_PLAN,
        theater: "agent",
        externalMcp: [{ serverId: id, stages: ["theater"], tools: [tool.wire], configRevision: "old" }],
      },
    )
    assert.deepEqual(Object.keys(changed.theater ?? {}), [])
  }),
)
