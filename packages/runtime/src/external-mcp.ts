import { ProxySetting } from "@effect-tavern/provider/src/proxy.ts"
import type { ToolProgressUpdate } from "@effect-tavern/provider/src/tools.ts"
import { type Effect, Schema } from "effect"
import { ExternalMcpId, SecretId } from "./ids.ts"
import type { MediaAsset } from "./generated-media.ts"
import { hashUtf8 } from "./storage.ts"
export { ExternalMcpId }

/** An HTTP header's name (RFC 9110 token); the protocol's own (`mcp-*`, `content-type`, `accept`) are the client's. */
const HeaderName = Schema.String.check(
  Schema.isPattern(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/),
  Schema.makeFilter(
    (name: string) =>
      !/^(?:mcp-|x-tavern-|content-type$|content-length$|accept$|host$|traceparent$|tracestate$)/i.test(name) ||
      `${name} is the protocol's own header`,
  ),
)

export const ExternalMcpPayload = Schema.Struct({
  name: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1)),
  url: Schema.String.check(
    Schema.makeFilter((value) => {
      if (!URL.canParse(value)) return false
      const url = new URL(value)
      return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && !url.hash
    }),
  ),
  secret: Schema.optionalKey(SecretId),
  header: Schema.optionalKey(HeaderName),
  proxy: Schema.optionalKey(ProxySetting),
  off: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ExternalMcpPayload = typeof ExternalMcpPayload.Type
export const ExternalMcpProblemCode = Schema.Literals(["unreachable", "timeout", "unauthorized", "not-mcp"])
export const ExternalMcpTool = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)),
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  inputSchema: Schema.Record(Schema.String, Schema.Json),
  readOnlyHint: Schema.optionalKey(Schema.Boolean),
})
export type ExternalMcpTool = typeof ExternalMcpTool.Type
export const ExternalMcpServer = Schema.Struct({
  id: ExternalMcpId,
  ...ExternalMcpPayload.fields,
  listing: Schema.optionalKey(
    Schema.Struct({ at: Schema.Number, protocol: Schema.String, tools: Schema.Array(ExternalMcpTool) }),
  ),
  problem: Schema.optionalKey(Schema.Struct({ at: Schema.Number, code: ExternalMcpProblemCode })),
})
export type ExternalMcpServer = typeof ExternalMcpServer.Type
export interface ForeignTool {
  readonly server: Pick<ExternalMcpServer, "id" | "name">
  readonly available?: () => boolean
  readonly configRevision: string
  readonly tool: ExternalMcpTool
  readonly wire: string
  readonly call: (
    input: unknown,
    lease: string,
    onUpdate?: (progress: ToolProgressUpdate) => void,
  ) => Effect.Effect<ForeignAnswer, { readonly code: string; readonly message: string }>
}
/** What a call came back with. `value` is all a model reads: it names each picture or sound by a short handle of this
 *  lease (`mediaRef: "media:1"`), never by a hash or an address. `media` is what those are, for the host's records. */
export interface ForeignAnswer {
  readonly value: Schema.Json
  readonly media: readonly MediaAsset[]
}
export interface ExternalTools {
  /** Synchronous snapshot. Never opens a connection. */
  readonly offer: () => readonly ForeignTool[]
  /** Reconstruct only the frozen descriptors, with execution still guarded by live grants. */
  readonly restore?: (ids: readonly ExternalMcpId[], names: readonly string[]) => readonly ForeignTool[]
  /** What a handle stands for in `lease`; none when that lease's calls made nothing by that name. */
  readonly resolve: (lease: string, mediaRef: string) => MediaAsset | undefined
  readonly release: (lease: string) => void
}

/** The most characters a provider takes in a tool name (OpenAI's 64; Anthropic and Gemini allow at least as many). */
const WIRE_MAX = 64
const PREFIX = "mcp__"

/** A foreign tool's wire name: `mcp__<server>__<tool>`, the tool's characters outside `[A-Za-z0-9_-]` as `_`; when that
 *  is too long or already taken (two names that differ only in such characters), cut and suffixed with a hash of the
 *  original name, so it stays the same name across runs. */
export const foreignToolName = (server: string, tool: string, taken: ReadonlySet<string> = new Set()): string => {
  const base = `${PREFIX}${server}__${tool.replace(/[^A-Za-z0-9_-]/g, "_")}`
  if (base.length <= WIRE_MAX && !taken.has(base)) return base
  const key = `${server}\u0000${tool}`.replace(/\p{Surrogate}/gu, "\uFFFD")
  for (let i = 0; ; i++) {
    const tag = hashUtf8(i ? `${key}\u0000${i}` : key).slice(0, 8)
    const candidate = `${base.slice(0, WIRE_MAX - tag.length - 1)}_${tag}`
    if (!taken.has(candidate)) return candidate
  }
}
