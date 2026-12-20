// What a request's settings cannot do together, said before anything is sent (#352 FR-4). Pure, no ai-sdk: the client
// imports it to show a conflict as the run settings are edited, the server refuses a run on it, and the tool loop checks
// its own request with it. A conflict here is a fact of the wire or of the driver, never a guess about a model: a
// combination that only some models refuse is left to the upstream's own error.
import type { Format } from "./url.ts"

/** The hat as the request wears it: how it delivers the reply, and whether its messages end the request in an assistant
 *  turn (a prefill). */
export interface HatProtocol {
  readonly deliver?: "text" | "tool" | undefined
  readonly prefill?: boolean | undefined
}
/** The connection's facts the check reads (a bound `Model` has them). `tools: false`: no native tool calling. */
export interface ProtocolModel {
  readonly format: Format
  readonly tools?: boolean | undefined
  readonly prefill: boolean
  readonly effort?: string | undefined
}
/** What the request sets beside them (a `CallOptions` has it): its effort over the connection's, its sampling. */
export interface ProtocolCall {
  readonly effort?: string | undefined
  readonly sampling?: { readonly temperature?: number | undefined; readonly topP?: number | undefined } | undefined
}

export type ProtocolConflict = { readonly message: string } & (
  | { readonly code: "tools-unsupported" }
  | { readonly code: "hat-prefill-unsupported" }
  | { readonly code: "hat-prefill-with-tools" }
  | { readonly code: "hat-deliver-tool-with-tools" }
  | { readonly code: "hat-deliver-tool-unsupported" }
  | { readonly code: "hat-deliver-tool-with-prefill" }
  | { readonly code: "sampling-with-thinking"; readonly knobs: readonly ("temperature" | "topP")[] }
  | { readonly code: "temperature-with-top-p" }
)

/** Every conflict of `hat`, `tools` (the names a native tool run declares) and `call` on `model`; none, they go
 *  together. */
export const checkProtocolCompatibility = (
  model: ProtocolModel,
  hat: HatProtocol | undefined,
  tools: readonly string[],
  call: ProtocolCall = {},
): ProtocolConflict[] => {
  const out: ProtocolConflict[] = []
  const native = model.tools !== false
  const run = tools.length > 0
  if (run && !native)
    out.push({ code: "tools-unsupported", message: "this connection does not support native tool calling" })
  if (hat?.prefill && !model.prefill)
    out.push({
      code: "hat-prefill-unsupported",
      message: "the hat ends the request in an assistant prefill, and this connection does not take one",
    })
  // A prefill holds only as the request's last message: the steps after the first end in tool results.
  if (hat?.prefill && run)
    out.push({
      code: "hat-prefill-with-tools",
      message: "the hat ends the request in an assistant prefill, which a multi-step tool run cannot keep last",
    })
  if (hat?.deliver === "tool") {
    if (run)
      out.push({
        code: "hat-deliver-tool-with-tools",
        message:
          "the hat delivers the reply through its own tool call, which a tool run would take for one of its tools",
      })
    if (!native)
      out.push({
        code: "hat-deliver-tool-unsupported",
        message: "the hat delivers through a tool, and this connection does not support native tool calling",
      })
    if (hat.prefill)
      out.push({
        code: "hat-deliver-tool-with-prefill",
        message: "the hat delivers through a tool, and a tool delivery cannot end in an assistant prefill",
      })
  }
  // @ai-sdk/anthropic drops temperature and top_p from a request with thinking on (the API refuses them there), and
  // top_p beside a temperature; the knob is never sent, so the run would not be what the settings say.
  if (model.format === "anthropic") {
    const effort = call.effort ?? model.effort
    const knobs = (["temperature", "topP"] as const).filter((k) => call.sampling?.[k] !== undefined)
    if (effort !== undefined && effort !== "off" && knobs.length)
      out.push({
        code: "sampling-with-thinking",
        knobs,
        message: `${knobs.join(" and ")} cannot be sent with thinking on (effort ${effort}): set effort off or leave them unset`,
      })
    else if (knobs.length === 2)
      out.push({
        code: "temperature-with-top-p",
        message: "Claude takes temperature or topP, not both: topP would be dropped",
      })
  }
  return out
}
