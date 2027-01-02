// What a request's settings cannot do together, said before anything is sent (#352 FR-4). A pure function of facts a
// reader also holds (the connection's capabilities, the hat, the tools, the knobs), so the run that sends, the tool loop
// checking its own request, and a Run settings panel showing the conflict as it is edited read one rule. Only conflicts
// the harness knows to be real: a protocol shape that cannot hold (a reply delivered whole through a hat's tool, or a
// prefill the reply continues, against tools that run in steps; a tool delivery ending in a prefill, which call.ts
// refuses), a capability the connection says it lacks, and a knob the driver would drop without a word (the run would
// not be what the settings say). No guessing by model name: a combination only some models refuse is left to the
// upstream's own error. Browser-safe: no ai-sdk here.
import { Schema } from "effect"
import type { Sampling } from "./call.ts"
import { resolveEffort, type Effort } from "./effort.ts"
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
/** The knobs a request names over its connection's own (a `CallOptions` has them). */
export interface ProtocolCall {
  readonly effort?: Effort | undefined
  readonly sampling?: { readonly temperature?: number | undefined; readonly topP?: number | undefined } | undefined
}

export const ProtocolConflictCode = Schema.Literals([
  "tools-unsupported",
  "prefill-unsupported",
  "hat-prefill-tools",
  "hat-deliver-tools",
  "hat-deliver-unsupported",
  "hat-deliver-prefill",
  "hat-handshake-unsupported",
  "sampling-with-thinking",
  "temperature-with-top-p",
])
export type ProtocolConflictCode = typeof ProtocolConflictCode.Type
const SamplingKnob = Schema.Literals(["temperature", "topP"])
/** One conflict in plain words; `knobs`: the sampling knobs it is about, for a panel to mark them. */
export const ProtocolConflictItem = Schema.Struct({
  code: ProtocolConflictCode,
  message: Schema.String,
  knobs: Schema.optionalKey(Schema.Array(SamplingKnob)),
})
export type ProtocolConflictItem = typeof ProtocolConflictItem.Type

/** A request refused before it left: every conflict found. */
export class ProtocolConflict extends Schema.TaggedError<ProtocolConflict>()("tavern/ProtocolConflict", {
  conflicts: Schema.Array(ProtocolConflictItem),
}) {
  readonly code = "protocol-conflict" as const
  override get message() {
    return this.conflicts.map((c) => c.message).join("; ")
  }
}

// A connection's defaults yield to thinking. Explicit knobs still go through the same compatibility check.
const excludesSampling = (format: Format, effort: Effort | undefined) =>
  format === "anthropic" && effort !== undefined && effort !== "off"

export const chatSamplingDefaults = (
  format: Format,
  effort: Effort | undefined,
  defaults: Pick<Sampling, "temperature" | "topP"> | undefined,
) => (excludesSampling(format, effort) ? undefined : defaults)

/** Every conflict between what the request asks and what its connection's protocol holds; none: it can leave. */
export const checkProtocolCompatibility = (
  model: ProtocolModel,
  hat: ProtocolHat | undefined,
  tools: readonly string[],
  call: ProtocolCall = {},
): ProtocolConflictItem[] => {
  const out: ProtocolConflictItem[] = []
  const add = (code: ProtocolConflictCode, message: string, knobs?: readonly ("temperature" | "topP")[]) =>
    out.push({ code, message, ...(knobs && { knobs }) })
  const noTools = model.tools === false
  const named = tools.length ? `the tools ${tools.join(", ")}` : ""
  if (tools.length && noTools) add("tools-unsupported", `this connection has no native tool calling for ${named}`)
  if (hat?.prefill && !model.prefill)
    add("prefill-unsupported", "the hat ends in an assistant message, and this connection does not take a prefill")
  // a prefill holds only as the request's last message: the steps after the first end in tool results
  if (tools.length && hat?.prefill)
    add("hat-prefill-tools", `the hat ends the request in a prefill the reply continues, which ${named} cannot follow`)
  if (hat?.deliver === "tool") {
    if (tools.length)
      add(
        "hat-deliver-tools",
        `the hat delivers the whole reply through its own tool, which ${named} cannot share a turn with`,
      )
    if (noTools)
      add("hat-deliver-unsupported", "the hat delivers through a tool, and this connection has no native tool calling")
    if (hat.prefill)
      add(
        "hat-deliver-prefill",
        "the hat delivers through a tool, and a tool delivery cannot end in an assistant prefill",
      )
  }
  if (hat?.handshake && noTools)
    add("hat-handshake-unsupported", "the hat writes tool handshakes, and this connection has no native tool calling")
  // @ai-sdk/anthropic drops temperature and top_p from a request with thinking on, and top_p beside a temperature,
  // with a warning nobody reads: the knob never leaves, so the run would not be what the settings say.
  if (model.format === "anthropic") {
    const effort = resolveEffort(model, call.effort)
    const knobs = (["temperature", "topP"] as const).filter((k) => call.sampling?.[k] !== undefined)
    if (excludesSampling(model.format, effort) && knobs.length)
      add(
        "sampling-with-thinking",
        `${knobs.join(" and ")} cannot be sent with thinking on (effort ${effort}): turn the effort off or leave them unset`,
        knobs,
      )
    else if (knobs.length === 2)
      add("temperature-with-top-p", "Claude takes temperature or top P, not both: top P would be dropped", knobs)
  }
  return out
}
