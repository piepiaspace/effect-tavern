import { ExternalStageToolsRef, type ExternalToolSet } from "./capabilities/env.ts"
import type { ExternalEvidence } from "./external-evidence.ts"
import type { ExternalTools, ForeignTool } from "./external-mcp.ts"
import type { ExecutionPlan, FrozenPlan } from "./plan.ts"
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
      const work = Effect.suspend(() =>
        f.available && !f.available()
          ? Effect.fail({ code: "unavailable", message: "The external tool is no longer available." })
          : f.call(input, lease, onUpdate),
      )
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

/** The most of one outside result the Narrator reads, in UTF-8 bytes. */
const EVIDENCE_BYTES = 8 * 1024

/** The tool with every answer kept in `results` under a `ref`, which the caller sees beside the whole answer. A media
 *  answer opens with its URIs (server external-mcp.ts), so the cut never takes them. */
const recorded = (f: ForeignTool, results: Map<string, ExternalEvidence>): ForeignTool => ({
  ...f,
  call: (input, lease, onUpdate) =>
    f.call(input, lease, onUpdate).pipe(
      Effect.map(({ value, mediaHashes }) => {
        const ref = `ext-${results.size + 1}`
        const text = typeof value === "string" ? value : JSON.stringify(value)
        results.set(ref, {
          serverId: f.server.id,
          tool: f.tool.name,
          text: untrustedForModel(text, EVIDENCE_BYTES),
        })
        return { value: { ref, result: value }, mediaHashes }
      }),
    ),
})

/** Only lookup receives the tools offered by its bound role. A retry may lose grants, never acquire new ones. */
export const stageMounts = (external: ExternalTools | undefined) => {
  const freeze = (plan: ExecutionPlan): ExecutionPlan => {
    if (!external || plan.stages.lookup !== "agent") return plan
    const offered = external.offer()
    const externalMcp = [...new Set(offered.map((f) => f.server.id))].map((serverId) => {
      const tools = offered.filter((f) => f.server.id === serverId)
      return {
        serverId,
        stages: ["lookup"] as const,
        tools: tools.map((t) => t.wire),
        configRevision: tools[0].configRevision,
      }
    })
    return externalMcp.length ? { ...plan, stages: { ...plan.stages, externalMcp } } : plan
  }
  const withExternal = <T, E, R>(body: Effect.Effect<T, E, R>, run: { mediaLease?: string }, frozen: FrozenPlan) =>
    Effect.suspend(() => {
      if (!external || frozen.lookup !== "agent" || !frozen.externalMcp?.length) return body
      const offered = external
        .offer()
        .filter((f) =>
          frozen.externalMcp?.some(
            (m) =>
              m.serverId === f.server.id &&
              m.configRevision === f.configRevision &&
              m.stages.includes("lookup") &&
              m.tools.includes(f.wire),
          ),
        )
      if (!offered.length) return body
      const lease = crypto.randomUUID()
      run.mediaLease = lease
      const results = new Map<string, ExternalEvidence>()
      const tools: ExternalToolSet = {
        lookup: Object.fromEntries(offered.map((f) => [f.wire, foreignLoopTool(recorded(f, results), lease)])),
        results,
      }
      return body.pipe(
        Effect.provideService(ExternalStageToolsRef, tools),
        Effect.ensuring(
          Effect.sync(() => {
            delete run.mediaLease
            external.release(lease)
          }),
        ),
      )
    })
  return { freeze, withExternal }
}
