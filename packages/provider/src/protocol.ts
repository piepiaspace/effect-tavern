// What a request asks of its connection's protocol, refused before the request leaves (#352 FR-4 ②). A pure function
// of facts a reader also holds (the connection's capabilities, the hat, the tools, the knobs), so the run that sends and
// a settings panel that shows the conflict ahead of any send read one rule. Only conflicts the harness knows to be real:
// a protocol shape that cannot hold (a reply delivered whole through a hat's tool, or continuing a prefill, against tools
// that run in steps; a capability the connection says it lacks), and a vendor's documented refusal of sampling under the
// thinking the harness itself turned on. No guessing by model name. Browser-safe: no ai-sdk here.
import { Schema } from "effect"
import type { Effort } from "./call.ts"
import type { Format } from "./url.ts"

/** The connection as bound (call.ts `Model` is one). */
export interface ProtocolModel {
  readonly format: Format
  /** Native tool calling: explicitly false is none. */
  readonly tools?: boolean | undefined
  readonly prefill: boolean
  readonly effort?: Effort | undefined
}
/** The hat a request wears, as the protocol meets it. */
export interface ProtocolHat {
  /** The reply comes back through the hat's delivery tool. */
  readonly deliver?: "text" | "tool" | undefined
  /** The request ends in the hat's own assistant message, which the reply continues. */
  readonly prefill?: boolean | undefined
  /** The hat writes tool handshakes (a call and its result) into the request. */
  readonly handshake?: boolean | undefined
}
/** The knobs a request names over its connection's own. */
export interface ProtocolCall {
  readonly effort?: Effort | undefined
  readonly sampling?: { readonly temperature?: number | undefined; readonly topP?: number | undefined } | undefined
}

export const ProtocolConflictCode = Schema.Literals([
  "tools-unsupported",
  "hat-deliver-tools",
  "hat-prefill-tools",
  "hat-deliver-unsupported",
  "hat-handshake-unsupported",
  "prefill-unsupported",
  "sampling-with-thinking",
])
export type ProtocolConflictCode = typeof ProtocolConflictCode.Type
export const ProtocolConflictItem = Schema.Struct({ code: ProtocolConflictCode, message: Schema.String })
export type ProtocolConflictItem = typeof ProtocolConflictItem.Type

/** A request refused before it left: every conflict found, each in plain words. */
export class ProtocolConflict extends Schema.TaggedError<ProtocolConflict>()("tavern/ProtocolConflict", {
  conflicts: Schema.Array(ProtocolConflictItem),
}) {
  readonly code = "protocol-conflict" as const
  override get message() {
    return this.conflicts.map((c) => c.message).join("; ")
  }
}

/** Every conflict between what the request asks and what its connection's protocol holds; none: it can leave. */
export const checkProtocolCompatibility = (
  model: ProtocolModel,
  hat: ProtocolHat | undefined,
  tools: readonly string[],
  call: ProtocolCall = {},
): ProtocolConflictItem[] => {
  const out: ProtocolConflictItem[] = []
  const add = (code: ProtocolConflictCode, message: string) => out.push({ code, message })
  const noTools = model.tools === false
  const named = tools.length ? `the tools ${tools.join(", ")}` : ""
  if (tools.length && noTools) add("tools-unsupported", `this connection has no native tool calling for ${named}`)
  if (tools.length && hat?.deliver === "tool")
    add(
      "hat-deliver-tools",
      `the hat delivers the whole reply through its own tool, which ${named} cannot share a turn with`,
    )
  if (tools.length && hat?.prefill)
    add("hat-prefill-tools", `the hat ends the request in a prefill the reply continues, which ${named} cannot follow`)
  if (hat?.deliver === "tool" && noTools)
    add("hat-deliver-unsupported", "the hat delivers through a tool, and this connection has no native tool calling")
  if (hat?.handshake && noTools)
    add("hat-handshake-unsupported", "the hat writes tool handshakes, and this connection has no native tool calling")
  if (hat?.prefill && !model.prefill)
    add("prefill-unsupported", "the hat ends in an assistant message, and this connection does not take a prefill")
  // Anthropic: extended thinking takes temperature only at 1 and top_p only from 0.95 (Claude API docs)
  const effort = call.effort ?? model.effort
  const { temperature, topP } = call.sampling ?? {}
  if (
    model.format === "anthropic" &&
    effort !== undefined &&
    effort !== "off" &&
    ((temperature !== undefined && temperature !== 1) || (topP !== undefined && topP < 0.95))
  )
    add(
      "sampling-with-thinking",
      `thinking (effort ${effort}) on Anthropic takes temperature only at 1 and top P only from 0.95: clear them or turn the effort off`,
    )
  return out
}
