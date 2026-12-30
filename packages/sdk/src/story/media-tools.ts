// A host's own picture and sound tools, as a story's media companions call them (runtime external-mcp.ts). The host keeps
// the bytes and says what it stored; the model is told a handle for each (`media:1`), good in its own run alone, and a
// turn keeps the hash.
import type { AgentDeltas } from "@effect-tavern/runtime/src/agents/index.ts"
import { foreignToolName, type ExternalTools, type ForeignTool } from "@effect-tavern/runtime/src/external-mcp.ts"
import type { MediaAsset } from "@effect-tavern/runtime/src/generated-media.ts"
import { ExternalMcpId } from "@effect-tavern/runtime/src/ids.ts"
import { Effect, type Schema } from "effect"

export type { MediaAsset } from "@effect-tavern/runtime/src/generated-media.ts"

/** What a call made, each object stored by the host under its hash. A turn names it at `/__media/<hash>.<ext>`, a path
 *  the host's page gives an address (`TurnMedia.address`, `@effect-tavern/sdk/frontend`). */
export interface MediaToolResult {
  readonly media: readonly MediaAsset[]
  /** Anything else the model should know of it. */
  readonly text?: string
}
export interface MediaToolContext {
  /** Aborts when the run is stopped or its story closes. */
  readonly signal: AbortSignal
}
/** One tool of the host's. What `call` throws, the model reads as a failure it can work around. */
export interface MediaTool {
  readonly name: string
  readonly description: string
  /** A JSON Schema of an object: what a call takes. */
  readonly input: Readonly<Record<string, Schema.Json>>
  readonly call: (input: unknown, context: MediaToolContext) => MediaToolResult | Promise<MediaToolResult>
}
/** Tools by the id of the role that has them. */
export type MediaTools = Readonly<Record<string, readonly MediaTool[]>>

const HOST = { id: ExternalMcpId.make("host"), name: "Host" }

/** The roles' settings with the host's tools as what each is granted: giving a role a tool is its leave to call it. */
export const granted = (settings: AgentDeltas = {}, tools: MediaTools = {}): AgentDeltas => ({
  ...settings,
  ...Object.fromEntries(
    Object.entries(tools).map(([id, own]) => [
      id,
      { ...settings[id], externalMcp: own.length ? [{ serverId: HOST.id, tools: own.map((t) => t.name) }] : [] },
    ]),
  ),
})

/** Each role's tools as a story calls them. */
export const externalOf = (tools: MediaTools) => {
  const leases = new Map<string, MediaAsset[]>()
  const handleOf = (i: number) => `media:${i + 1}`
  const handled = (lease: string, asset: MediaAsset): string => {
    const made = leases.get(lease) ?? []
    leases.set(lease, made)
    const had = made.findIndex((m) => m.hash === asset.hash)
    return handleOf(had >= 0 ? had : made.push(asset) - 1)
  }
  const foreign = (tools: readonly MediaTool[]): readonly ForeignTool[] => {
    const taken = new Set<string>()
    return tools.map(({ name, description, input, call }) => {
      const wire = foreignToolName(HOST.id, name, taken)
      taken.add(wire)
      return {
        server: HOST,
        configRevision: "",
        tool: { name, description, inputSchema: input },
        wire,
        call: (given, lease) =>
          Effect.tryPromise({
            try: async (signal) => call(given, { signal }),
            catch: (e) => ({ code: "tool_failed", message: e instanceof Error ? e.message : String(e) }),
          }).pipe(
            Effect.map(({ media, text }) => ({
              value: {
                media: media.map((m) => ({ mediaRef: handled(lease, m), kind: m.kind, mimeType: m.mime })),
                ...(text && { value: text }),
              },
              media,
            })),
          ),
      }
    })
  }
  return (agent: string): ExternalTools => ({
    offer: () => foreign(tools[agent] ?? []),
    resolve: (lease, mediaRef) => leases.get(lease)?.find((_, i) => handleOf(i) === mediaRef),
    release: (lease) => void leases.delete(lease),
  })
}
