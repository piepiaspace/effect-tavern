// What a narrate request carries, part by part (#350): its tokens by the zone each message stands in (trace.ts
// `MessageZone`), estimated from its characters (tokens.ts). The one meter of a request's input: the request
// preparation (capabilities/narrate-request.ts) reads it over the request it assembled, a message of the history the
// same way (`messageTokens`), and the reading it makes rides the preview and the call (budget.ts `RequestReading`).
import type { Message } from "@effect-tavern/provider/src/call.ts"
import { Schema } from "effect"
import { tokens } from "./tokens.ts"
import type { DeliveryToolTrace, MessageTrace, MessageZone, WrapTrace } from "./trace.ts"

const Tokens = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
/** A request's input, estimated per part. */
export const InputComposition = Schema.Struct({
  /** The standing context, the fiction, the hat's lead and head. */
  head: Tokens,
  /** The recent transcript, as it goes out (a turn's reasoning sent back, the interludes' wrapping). */
  history: Tokens,
  /** This turn: what was delivered and recalled for it, the state, the storybook, the directions, the player's line. */
  turn: Tokens,
  /** The tail, the hat's tail, and on a continuation the prose already written. */
  tail: Tokens,
  /** The delivery tool's own wording, under tool delivery (under a wrap, the context it carries counts by zone). */
  tool: Tokens,
})
export type InputComposition = typeof InputComposition.Type

/** A request as assembled or as sent: its messages and their traces, and the delivery tool and wrap when it has them. */
export interface ComposedRequest {
  readonly messages: readonly Message[]
  readonly traces: readonly MessageTrace[]
  readonly tool?: Pick<DeliveryToolTrace, "name" | "description" | "param"> | undefined
  readonly wrap?: (Pick<WrapTrace, "traces" | "context"> & { readonly messages: readonly Message[] }) | undefined
}

const textOf = (m: Message | undefined): string => {
  if (!m) return ""
  if (typeof m.content === "string") return m.content
  return m.content
    .map((p) => {
      if ("text" in p && typeof p.text === "string") return p.text
      if (p.type === "tool-call") return typeof p.input === "string" ? p.input : JSON.stringify(p.input ?? "")
      if (p.type === "tool-result" && "value" in p.output)
        return typeof p.output.value === "string" ? p.output.value : JSON.stringify(p.output.value)
      return ""
    })
    .join("\n")
}

/** One message's tokens, as the composition counts it. */
export const messageTokens = (m: Message | undefined) => tokens(textOf(m))

const PART: Record<MessageZone, keyof InputComposition> = {
  head: "head",
  history: "history",
  input: "turn",
  turn: "turn",
  tail: "tail",
}

export const inputComposition = (r: ComposedRequest): InputComposition => {
  const out = { head: 0, history: 0, turn: 0, tail: 0, tool: 0 }
  const add = (messages: readonly Message[], traces: readonly MessageTrace[]) => {
    for (const tr of traces) out[PART[tr.zone]] += messageTokens(messages[tr.index])
  }
  add(r.messages, r.traces)
  if (r.wrap) add(r.wrap.messages, r.wrap.traces)
  if (r.tool) {
    const d = r.tool.description
    const own = r.wrap ? d.slice(0, r.wrap.context.start) + d.slice(r.wrap.context.end) : d
    out.tool = tokens([r.tool.name, own, r.tool.param].join("\n"))
  }
  return out
}

/** A request's whole input, estimated. */
export const inputTotal = (c: InputComposition) => c.head + c.history + c.turn + c.tail + c.tool
