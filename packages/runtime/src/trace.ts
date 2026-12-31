import type { CardId, NodeId, ResourceId } from "./ids.ts"
// Source attribution and request-trace types for Prompt Tree preview and Inspector traces.
// Browser-safe: imports types only from @effect-tavern/provider so runtime/layer/fragment stay pure.
import type { CacheTtl } from "@effect-tavern/provider/src/cache.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import type { Cond } from "./cond.ts"
import type { MediaAsset } from "./generated-media.ts"

export type SourceKind = "harness" | "pack" | "local" | "card" | "persona" | "hat" | "story" | "runtime"

export interface ConditionDetail {
  path: string
  label: string
  expr: string
  passed: boolean
  actual: unknown
  skipped?: boolean
}

export interface SourceRef {
  kind: SourceKind
  label?: string
  from?: string
  builtIn?: boolean
  path?: string
  cardId?: CardId
  packId?: string
  packName?: string
  personaId?: string
  personaName?: string
  hatId?: string
  hatName?: string
  hatStage?: "narrate" | "review"
  hatSlot?: "lead" | "head" | "turn" | "tail"
  hatIndex?: number
  entryId?: string
  resourceId?: ResourceId
  layer?: number
  sectionId?: string
  fragmentId?: string
  when?: Cond
  whenText?: string
  whenResult?: boolean
  whenDetails?: readonly ConditionDetail[]
  rawText?: string
  nodeId?: NodeId
  /** The nodes a story source covers: an interlude's run of steps. */
  nodes?: { from: number; to: number }
}

export type SpanKind =
  | "lead"
  | "persona"
  | "fragment"
  | "fiction"
  | "hat"
  | "history"
  | "input"
  | "context"
  | "turn"
  | "tail"
  | "wrap" // `harness.narrate.wrap`: the user message the harness adds under a hat's wrap (#220)

export interface Span {
  start: number
  end: number
  kind: SpanKind
  source: SourceRef
}

export type MessageZone = "head" | "history" | "input" | "turn" | "tail"

export type MessageSubzone =
  | "hat-lead"
  | "lead"
  | "standing_context" // `<standing_context>`: resolved head fragments and standing pack entries
  | "fiction"
  | "hat-head"
  | "chronicle" // `<chronicle>`: retired-window story record before the recent transcript (#390)
  | "history"
  | "interlude" // `<world_interlude>`: in the history, the steps between two exchanges; after the input, this turn's own
  | "hat-turn"
  | "input"
  | "context"
  | "turn"
  | "tail"
  | "hat-tail"
  | "continuation" // the partial assistant reply on a length continuation
  | "wrap" // under a hat's wrap: the `narrate.wrap` user message, last, when the hat's lead and tail hold no user message

export interface MessageTrace {
  external?: { readonly serverId: string; readonly tool: string; readonly media: readonly MediaAsset[] }
  index: number
  zone: MessageZone
  subzone: MessageSubzone
  role: "system" | "user" | "assistant" | "tool"
  wiredRole?: "system" | "user" | "assistant" | "tool"
  contentKind: "text" | "parts"
  chars: number
  partSummary?: {
    textCount: number
    reasoningCount: number
    reasoningChars: number
    toolCallCount?: number
    toolResultCount?: number
  }
  wholeMessage?: boolean
  source?: SourceRef
  spans: readonly Span[]
  /** The cache breakpoint sent after this message (provider cache.ts `compileCache`): none when nothing is cached. */
  breakpoint?: { zone: "head" | "history"; ttl?: CacheTtl }
}

export type OmittedReason =
  | "when_false"
  | "disabled"
  | "empty_text"
  | "empty_slot"
  | "outside_window" // a turn before the recent transcript's cut
  | "earlier_passage" // a turn before the last passage boundary: the request's history starts at the boundary
  | "invalid"
  | "not_wrapped" // under a hat's wrap: part of a message the text form cannot carry (hand-written hat reasoning)
  | "agent_protocol_incompatible" // an Agent preserves the compatible Hat slots, dropping only tool delivery or a final prefill
  | "attachment_spilled" // the body is available by content hash, while only its opening is inline
  | "cross_model_reasoning" // signed reasoning from a different model/wire format omitted on handoff

export type OmittedCategory = "frame" | "tail" | "fiction" | "hat" | "turn" | "name" | "entry"

export interface OmittedItem {
  category: OmittedCategory
  id: string
  label?: string
  reason: OmittedReason
  detail?: string
  earlierPassage?: { turns: number; boundary: number }
  missingHoles?: readonly string[]
  source: SourceRef
  preview?: string
}

/** The narrate delivery tool in force under `deliver: "tool"` (#221), each field as sent, with where its wording came
 *  from: the hat's own `tool` override (`kind: "hat"`, `path: "tool.name" | "tool.description" | "tool.param"`) or the
 *  harness's built-in default (`builtIn: true`, `path: "harness.deliver.tool" | "harness.deliver.param"`; for the name,
 *  `narrative`). Under wrap `description` is the whole
 *  description sent, the serialized context included; `sources.description` is its own wording's. */
export interface DeliveryToolTrace {
  name: string
  description: string
  param: string
  sources: { name: SourceRef; description: SourceRef; param: SourceRef }
}

/** One wrapped message's section in the tool description: `<message role="…">` … `</message>`. Offsets are into
 *  `DeliveryToolTrace.description`; `body` is the message's text inside the tags, the span offsets of
 *  `WrapTrace.traces[trace]` are relative to `body.start` (text messages; a parts message is `wholeMessage`). */
export interface WrapSection {
  trace: number
  start: number
  end: number
  body: { start: number; end: number }
}

/** Narrate under a hat's wrap (#220): every message but the hat's lead and tail, as it would have been sent, moved
 *  into the delivery tool's description. `traces` are those messages' traces (zones, subzones, sources and spans as in
 *  the unwrapped document; `index` counts within the wrapped messages; never a `breakpoint`). `context` is where the
 *  serialized sections sit in the description, the rest being its own wording. The prefix cache is off under wrap: the
 *  tool definition, first in every vendor's cache order, changes each turn, so no message carries a breakpoint. */
export interface WrapTrace {
  traces: readonly MessageTrace[]
  sections: readonly WrapSection[]
  context: { start: number; end: number }
}

export interface WireErrorInfo {
  code: "prefill_disallowed"
  message: string
  messageIndex: number
  /** Absent: no connection is routed, and the hat's tool delivery refuses the prefill on any. */
  format?: Format
  source?: SourceRef
}
