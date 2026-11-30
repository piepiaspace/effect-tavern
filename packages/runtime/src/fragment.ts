import { isToolName, NARRATIVE_TOOL, toolNameProblem } from "@effect-tavern/provider/src/deliver.ts"
import { Schema } from "effect"
import { Cond, holds, expandState, type State } from "./cond.ts"
import type { CardPersona } from "./card.ts"
import type { SourceRef } from "./trace.ts"

export const Fragment = Schema.Struct({
  id: Schema.String,
  text: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String), // a fiction module's shown name (the id when absent): the card page lists modules by it, never by their text
  role: Schema.optionalKey(Schema.Literals(["system", "user", "assistant"])),
  enabled: Schema.optionalKey(Schema.Boolean),
  when: Schema.optionalKey(Cond),
  // GLOSSARY Head / Tail: no depth, only head or tail. head (absent) = the shared prefix; tail = the end of the narrate request,
  // after this turn's directives and before the hat's tail (request.ts); no other stage reads a tail fragment
  at: Schema.optionalKey(Schema.Literals(["head", "tail"])),
})
export type Fragment = typeof Fragment.Type
export const isConstrainedFiction = (f: Fragment): boolean =>
  f.when !== undefined || (f.role !== undefined && f.role !== "system")

export const decodeFragments = Schema.decodeUnknownSync(Schema.Array(Fragment))

/** What the model wrote, as parts: the prose, and reasoning carrying whatever the provider needs to take it back. */
export type Part =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string; providerOptions?: Record<string, Record<string, unknown>> }
export interface Msg {
  role: "system" | "user" | "assistant"
  text: string
  /** A past assistant turn as parts; whether they go back to the model (reasoning included) is the connection's call. */
  parts?: readonly Part[]
  nodeId?: number
  summaryRange?: { from: number; to: number }
  source?: SourceRef
}

/** An insertion at the caret, never sent: `text` goes before the caret, `after` behind it, a selection lands between
 *  them (the shape of SillyTavern's 输入助手: a template and where the cursor goes next). */
export interface Insert {
  text: string
  after?: string
}
/** A quick input with a meaning in play: a perception scope (心声), the note channel, a direction to the narrator. The
 *  ecosystem's quick replies as player-layer data (the starter pack's, starter-pack.ts). */
export const Snippet = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  text: Schema.String,
  after: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.Boolean), // on pick the send goes to the narrator (the note channel)
})
export type Snippet = typeof Snippet.Type
/** A format key: a typing convenience with no meaning in play (brackets a phone keyboard lacks). Labelled by its glyph. */
export const Format = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  text: Schema.String,
  after: Schema.optionalKey(Schema.String),
})
export type Format = typeof Format.Type
// A hat: the protocol shell a connection wears so its model opens in continuation mode, a library row of the player's
// (`/hats`) that the routing puts on a stage (session.ts `Routing.hat`, `stageHats`). Every message is player data; the
// harness has none of its own. narrate (writes prose) wears narrate.{lead,head,turn,tail}; check, polish, record (read prose) wear review.head; lookup, decide, direct
// (read ledger lines and menus) wear nothing.
export const HatRoleMessage = Schema.Struct({
  role: Schema.Literals(["system", "user", "assistant"]),
  text: Schema.String,
  reasoning: Schema.optionalKey(Schema.String),
})
export type HatRoleMessage = typeof HatRoleMessage.Type

export const HatToolHandshake = Schema.Struct({
  role: Schema.Literal("tool"),
  toolName: Schema.String,
  toolInput: Schema.optionalKey(Schema.String),
  text: Schema.String,
  toolCallId: Schema.optionalKey(Schema.String),
  reasoning: Schema.optionalKey(Schema.String),
})
export type HatToolHandshake = typeof HatToolHandshake.Type

export const HatEntry = Schema.Union([HatRoleMessage, HatToolHandshake])
export type HatEntry = typeof HatEntry.Type

export const HAT_NARRATE_SLOTS = ["lead", "head", "turn", "tail"] as const
export type HatNarrateSlot = (typeof HAT_NARRATE_SLOTS)[number]

const HatSlot = Schema.optionalKey(Schema.Array(HatEntry))
export const Hat = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  deliver: Schema.optionalKey(Schema.Literals(["text", "tool"])),
  toolChoice: Schema.optionalKey(Schema.Literals(["auto", "force"])),
  // the delivery tool's identity and wording (#221): the name is the hat's alone (an identifier, default `narrative`); a
  // blank description or param keeps the harness's ask (`narrate.deliver.tool`, `narrate.deliver.param`). Tool delivery only.
  tool: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      description: Schema.optionalKey(Schema.String),
      param: Schema.optionalKey(Schema.String),
    }),
  ),
  // #220 tool wrap: narrate's story context goes into the delivery tool's description and `messages[]` keeps only the
  // hat's lead and tail (request.ts `wrapNarrate`). Tool delivery only, with either toolChoice.
  wrap: Schema.optionalKey(Schema.Boolean),
  narrate: Schema.optionalKey(
    Schema.Struct({
      lead: HatSlot,
      head: HatSlot,
      turn: HatSlot,
      tail: HatSlot,
    }),
  ),
  review: Schema.optionalKey(Schema.Struct({ head: HatSlot })),
})
export type Hat = typeof Hat.Type

/** The hat in its one stored shape: `toolChoice`, `tool` and `wrap` only under `deliver: "tool"` (toolChoice defaulting
 *  to `auto`); a blank `tool` field, an empty `tool` and `wrap: false` dropped. Never contradictory. */
export const normalizeHatDelivery = <T extends Omit<Hat, "id">>({ toolChoice, tool, wrap, ...hat }: T): T => {
  if (hat.deliver !== "tool") return hat as T
  const kept = Object.fromEntries(
    Object.entries(tool ?? {}).filter(([, v]) => typeof v === "string" && v.trim() !== ""),
  ) as NonNullable<Hat["tool"]>
  return {
    ...hat,
    toolChoice: toolChoice ?? "auto",
    ...(Object.keys(kept).length > 0 && { tool: kept }),
    ...(wrap === true && { wrap: true }),
  } as T
}

/** Whether the hat wraps narrate's story context into its delivery tool (#220): tool delivery with `wrap: true`. */
export const hatWraps = (hat: Pick<Hat, "deliver" | "wrap"> | undefined): boolean =>
  hat?.deliver === "tool" && hat.wrap === true

/** The delivery tool's name a hat puts in force: its own `tool.name`, else `narrative`; none under text delivery. */
export const hatToolName = (hat: Pick<Hat, "deliver" | "tool"> | undefined): string | undefined =>
  hat?.deliver === "tool" ? hat.tool?.name?.trim() || NARRATIVE_TOOL : undefined

/** Plain words for why the hat's delivery tool name cannot be sent, or undefined when it can or names none. */
export const hatToolProblem = (hat: Pick<Hat, "tool">): string | undefined => {
  const name = hat.tool?.name
  return name === undefined || name.trim() === "" || isToolName(name) ? undefined : toolNameProblem(name)
}

/** Whether a HatEntry carries non-blank content (skipping empty editor rows). */
export const hatEntryActive = (entry: HatEntry): boolean =>
  entry.role === "tool"
    ? Boolean(entry.toolName.trim())
    : Boolean(entry.text.trim() || (entry.role === "assistant" && entry.reasoning?.trim()))

/** Whether a Hat declares at least one non-blank `role: "tool"` handshake in the given stage. */
export const hatHasToolHandshake = (hat: Hat | undefined, stage: "narrate" | "review" = "narrate"): boolean => {
  if (!hat) return false
  if (stage === "review") return (hat.review?.head ?? []).some((e) => e.role === "tool" && Boolean(e.toolName.trim()))
  return HAT_NARRATE_SLOTS.some((slot) =>
    (hat.narrate?.[slot] ?? []).some((e) => e.role === "tool" && Boolean(e.toolName.trim())),
  )
}

/** Whether a Hat writes reasoning on an assistant message or a tool handshake in the given stage (anthropic never sends it). */
export const hatHasReasoning = (hat: Hat | undefined, stage: "narrate" | "review" = "narrate"): boolean => {
  if (!hat) return false
  const entries =
    stage === "review" ? (hat.review?.head ?? []) : HAT_NARRATE_SLOTS.flatMap((s) => hat.narrate?.[s] ?? [])
  return entries.some(
    (e) => (e.role === "assistant" || e.role === "tool") && hatEntryActive(e) && Boolean(e.reasoning?.trim()),
  )
}

/** A rendered prompt with its authored identity and trace metadata. Structured anchors carry their tags when written to the request. */
export interface Slotted extends Msg {
  id?: string
  label?: string
  persona?: CardPersona
  hatStage?: "narrate" | "review"
  hatSlot?: HatNarrateSlot
  hatIndex?: number
}

export type HeadInput = Fragment & {
  source?: SourceRef
  persona?: CardPersona
}

export interface HeadOmitted {
  fragment: HeadInput
  reason: "disabled" | "when_false" | "empty_slot" | "empty_text"
  when?: Cond
}

/** Head messages and omitted entries: `enabled`/options and `when` evaluated in document order. */
export const evaluateHead = (
  layers: readonly HeadInput[],
  { state = {}, options = {} }: { state?: State; options?: Record<string, boolean> } = {},
): { kept: Slotted[]; omitted: HeadOmitted[] } => {
  const kept: Slotted[] = []
  const omitted: HeadOmitted[] = []
  for (const f of layers) {
    if (!(options[f.id] ?? f.enabled ?? true)) {
      omitted.push({ fragment: f, reason: "disabled" })
      continue
    }
    if (f.when && !holds(f.when, state)) {
      omitted.push({ fragment: f, reason: "when_false", when: f.when })
      continue
    }
    const raw = f.persona?.text ?? f.text
    const expanded = expandState(raw ?? "", state)
    const text = f.persona ? expanded.trim() : expanded
    if (f.persona ? !text && !f.persona.name?.trim() : !raw) {
      omitted.push({ fragment: f, reason: raw === undefined ? "empty_slot" : "empty_text" })
      continue
    }
    const entry: Slotted = {
      id: f.id,
      role: f.role ?? "system",
      text,
      ...(f.label !== undefined && { label: f.label }),
      ...(f.persona && { persona: { ...f.persona, text } }),
      ...(f.source !== undefined && {
        source: {
          ...f.source,
          ...(f.when !== undefined && { when: f.when, whenResult: true }),
          ...(raw !== undefined && !f.source.rawText && { rawText: raw }),
        },
      }),
    }
    kept.push(entry)
  }
  return { kept, omitted }
}

/** Standing entries at a state: a state hole is filled wherever its entry sits, the head as the tail; the wording as
 *  written stays on the source. */
export const standingAt = (standing: readonly Slotted[], state: State): Slotted[] =>
  standing.map((m) => {
    const text = expandState(m.text, state)
    if (text === m.text) return m
    return { ...m, text, ...(m.source && { source: { ...m.source, rawText: m.source.rawText ?? m.text } }) }
  })

/** What a stage's request takes of the resolved layers at a state, the one recipe the session, the preview and
 *  `card view` share: the frame is the persona then the standing entries, the tail the tail entries. `enabled` and
 *  `when` only filter; what they left out is `omitted`. */
export const staged = (
  layers: { frame: readonly HeadInput[]; standing: readonly Slotted[]; tail: readonly HeadInput[] },
  state: State,
): { frame: Slotted[]; tail: Slotted[]; omitted: { frame: HeadOmitted[]; tail: HeadOmitted[] } } => {
  const frame = evaluateHead(layers.frame, { state })
  const tail = evaluateHead(layers.tail, { state })
  return {
    frame: [...frame.kept, ...standingAt(layers.standing, state)],
    tail: tail.kept,
    omitted: { frame: frame.omitted, tail: tail.omitted },
  }
}

/** Head messages: `enabled`/options and `when` evaluated, in zone then document order. Order is the author's; a
 * `when` flip costs one cache miss on a rare event, not a reordering of the document. */
export const head = (
  layers: readonly HeadInput[],
  { state = {}, options = {} }: { state?: State; options?: Record<string, boolean> } = {},
): Slotted[] => evaluateHead(layers, { state, options }).kept
