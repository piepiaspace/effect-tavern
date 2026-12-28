// What an incident grant freezes (chat.ts `ChatIncidentGrant.frozenEvidence`), the moment the player opens a free chat
// on a failed call: the call's request shape (who spoke, how much, which tools, never the words), the upstream's error
// masked and cut, and the route and hat the call ran under, as facts with no secret in them. The diagnostics operations
// read only this; later retries and the call log's eviction leave it as it was. Browser-safe, no runtime value besides
// the schemas.
import { Schema } from "effect"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** One message of the request as its shape: its role, its length in characters, and its parts' kinds when it is more
 *  than plain text (`text`, `reasoning`, `tool-call:<name>`, `tool-result:<name>`, `image`, `file`). */
export const MessageShape = Schema.Struct({
  role: Schema.String,
  chars: Count,
  parts: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type MessageShape = typeof MessageShape.Type

/** The upstream's answer to the failed request: masked, defanged, and its body cut to 4 KiB (untrusted.ts). */
export const UpstreamError = Schema.Struct({
  code: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  requestId: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  message: Schema.String,
  body: Schema.optionalKey(Schema.String),
  attempts: Schema.optionalKey(Count),
})
export type UpstreamError = typeof UpstreamError.Type

/** A request refused before it left (trace.ts `WireErrorInfo`: the connection refuses the prefill it was given). */
export const LocalWireError = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  messageIndex: Schema.Int,
  format: Schema.optionalKey(Schema.String),
})

export const RequestShape = Schema.Struct({
  phase: Schema.String,
  model: Schema.optionalKey(Schema.String),
  /** The stage's pass on the decision model rather than a language model call. */
  via: Schema.optionalKey(Schema.Literal("decision")),
  task: Schema.optionalKey(Schema.String),
  product: Schema.optionalKey(Schema.String),
  /** The role that asked and what it ran on, as the call recorded it; `"unknown"` on a story's call stored before calls
   *  did, whose route and hat are left out too. */
  agent: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        id: Schema.String,
        work: Schema.String,
        provider: Schema.optionalKey(Schema.String),
        hat: Schema.optionalKey(Schema.String),
        effort: Schema.optionalKey(Schema.String),
      }),
      Schema.Literal("unknown"),
    ]),
  ),
  /** Narrate's prose asked through the hat's delivery tool. */
  deliver: Schema.optionalKey(Schema.Literal("tool")),
  /** The hat wrapped the context into its delivery tool. */
  wrap: Schema.Boolean,
  cache: Schema.optionalKey(Schema.Literal("off")),
  messageCount: Count,
  roleCounts: Schema.Record(Schema.String, Count),
  totalChars: Count,
  messages: Schema.Array(MessageShape),
  toolNames: Schema.Array(Schema.String),
  /** The recent transcript's window the history was cut to: its numbers only. */
  window: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  usage: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  ms: Schema.optionalKey(Schema.Finite),
  at: Schema.optionalKey(Schema.Int),
  upstream: Schema.optionalKey(UpstreamError),
  wireError: Schema.optionalKey(LocalWireError),
})
export type RequestShape = typeof RequestShape.Type

/** The connection the call ran on, as facts: never its key or headers; `url` is the actual masked URL the failed
 *  request hit, never reconstructed from current settings. */
export const RouteFacts = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  format: Schema.optionalKey(Schema.String),
  host: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  prefill: Schema.optionalKey(Schema.Boolean),
  tools: Schema.optionalKey(Schema.Boolean),
  reasoningBack: Schema.optionalKey(Schema.Boolean),
  effort: Schema.optionalKey(Schema.String),
})
export type RouteFacts = typeof RouteFacts.Type

/** The hat the call wore, as its switches: which slots it fills, not what it writes in them. */
export const HatFacts = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  deliver: Schema.optionalKey(Schema.Literals(["text", "tool"])),
  toolChoice: Schema.optionalKey(Schema.Literals(["auto", "force"])),
  wrap: Schema.optionalKey(Schema.Boolean),
  toolName: Schema.optionalKey(Schema.String),
  slots: Schema.Array(Schema.String),
})
export type HatFacts = typeof HatFacts.Type

export const IncidentEvidence = Schema.Struct({
  request: RequestShape,
  route: Schema.optionalKey(RouteFacts),
  hat: Schema.optionalKey(HatFacts),
})
export type IncidentEvidence = typeof IncidentEvidence.Type
