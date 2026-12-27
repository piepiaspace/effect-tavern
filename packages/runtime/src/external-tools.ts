import { ExternalStageToolsRef, type ExternalToolSet } from "./capabilities/env.ts"
import type { ExternalTools, ForeignTool } from "./external-mcp.ts"
import {
  EXECUTABLE_STAGES,
  type ExecutableStage,
  type ExecutionPlan,
  type FrozenPlan,
  type PipelinePolicy,
} from "./plan.ts"
import { jsonTool, type LoopTool } from "@effect-tavern/provider/src/tools.ts"
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { type Context, Effect } from "effect"
import { DEFAULT_EXTERNAL_TOOL_EXEC_MS, DEFAULT_EXTERNAL_TOOL_IDLE_MS } from "./agent-core/budget.ts"
import { authorizeAndAudit, type CallContext } from "./catalog/authorize.ts"
import { untrustedForModel } from "./catalog/untrusted.ts"
import { inlineToolRefs } from "./partial-json-schema.ts"

/** A story mount is granted explicitly by the player. Chat calls pass through the live approval gate. */
export const foreignLoopTool = (
  f: ForeignTool,
  lease: string,
  chat?: Omit<CallContext, "callId" | "surface">,
  services?: Context.Context<unknown>,
): LoopTool => {
  const title = f.server.name + " · " + (f.tool.title ?? f.tool.name)
  return jsonTool({
    description: untrustedForModel(title + " " + (f.tool.description ?? ""), 4096),
    inputSchema: inlineToolRefs(f.tool.inputSchema),
    execMs: DEFAULT_EXTERNAL_TOOL_EXEC_MS,
    idleMs: DEFAULT_EXTERNAL_TOOL_IDLE_MS,
    execute: (input, { toolCallId, onUpdate }) => {
      const work = Effect.suspend(() => f.call(input, lease, onUpdate))
      const result = chat
        ? authorizeAndAudit(
            { name: `catalog.external.${f.wire}`, title, effects: f.server.trusted ? {} : { reachesOutside: true } },
            { ...chat, surface: "chat", callId: toolCallId },
            input,
            work,
          )
        : work
      const detail = { serverId: f.server.id, tool: f.tool.name }
      return (services ? Effect.provideContext(result, services) : result).pipe(
        Effect.match({
          onSuccess: ({ value, mediaHashes }): ToolResult => ({ ok: true, value, detail: { ...detail, mediaHashes } }),
          onFailure: ({ code, message }): ToolResult => ({
            ok: false,
            code,
            message: untrustedForModel(message),
            detail: { ...detail, mediaHashes: [] },
          }),
        }),
      )
    },
  })
}

export const stageMounts = (external: ExternalTools | undefined, policy?: () => PipelinePolicy | undefined) => {
  // A read-only projection never needs the registry. A run reads the player's grants and listing once.
  const snapshot = () => {
    const mounts = policy?.()?.externalMcp ?? []
    const offered = external && mounts.length ? external.offer(mounts.map((m) => m.serverId)) : []
    const allows = (id: string, stage: ExecutableStage) =>
      mounts.some((m) => m.serverId === id && (!m.stages || m.stages.includes(stage)))
    return { offered, allows }
  }
  const read = () => snapshot()
  const freeze = (plan: ExecutionPlan): ExecutionPlan => {
    const { offered, allows } = read()
    const externalMcp = [...new Set(offered.map((f) => f.server.id))].flatMap((serverId) => {
      const stages = EXECUTABLE_STAGES.filter((stage) => plan.stages[stage] === "agent" && allows(serverId, stage))
      const tools = offered.filter((f) => f.server.id === serverId)
      return stages.length
        ? [{ serverId, stages, tools: tools.map((t) => t.wire), configRevision: tools[0].configRevision }]
        : []
    })
    return externalMcp.length ? { ...plan, stages: { ...plan.stages, externalMcp } } : plan
  }
  const withExternal = <T, E, R>(body: Effect.Effect<T, E, R>, run: { mediaLease?: string }, retryPlan?: FrozenPlan) =>
    Effect.suspend(() => {
      const { offered, allows } = read()
      if (!external || !offered.length) return body
      const lease = crypto.randomUUID()
      run.mediaLease = lease
      const entries = offered.map((f) => ({ f, tool: foreignLoopTool(f, lease) }))
      const allowed = (stage: ExecutableStage, f: ForeignTool) =>
        allows(f.server.id, stage) &&
        (!retryPlan ||
          retryPlan.externalMcp?.some(
            (m) =>
              m.serverId === f.server.id &&
              m.configRevision === f.configRevision &&
              m.stages.includes(stage) &&
              m.tools.includes(f.wire),
          ))
      const tools: ExternalToolSet = Object.fromEntries(
        EXECUTABLE_STAGES.map((stage) => [
          stage,
          Object.fromEntries(entries.filter(({ f }) => allowed(stage, f)).map(({ f, tool }) => [f.wire, tool])),
        ]),
      )
      return body.pipe(
        Effect.provideService(ExternalStageToolsRef, tools),
        Effect.ensuring(Effect.sync(() => external.release(lease))),
      )
    })
  return { freeze, withExternal }
}
