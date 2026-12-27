// PromptCompiler: the documents a model reads, compiled with no model and no story. `assembleNarrate` is the one narrate
// assembly, zoned as a call hands it to its provider; `compileNarrate` the request it makes, as the design-time Prompt
// Tree and an outside caller read it; `compileOffstage` the document of every other stage (lookup, direct, polish,
// record and its theaters) over the standing context it is given.
import { CallCadenceRef, compileCache, type CacheMode, type CallCadence } from "@effect-tavern/provider/src/cache.ts"
import type { Message, Model } from "@effect-tavern/provider/src/call.ts"
import { signedOnly, wire } from "@effect-tavern/provider/src/messages.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { Effect, Schema } from "effect"
import { assemble, prepareCard, type Assembly } from "../assembly.ts"
import { activeLore, Card } from "../card.ts"
import { type State as Paths } from "../cond.ts"
import type { DeliverySnapshot } from "../context.ts"
import { evaluateHead, Hat, staged, type HeadInput, type Msg, type Slotted } from "../fragment.ts"
import { ExternalEvidence } from "../external-evidence.ts"
import { ResourceId } from "../ids.ts"
import { PromptInput, TurnInput } from "../prompt-input.ts"
import type { Input } from "../journal.ts"
import { Layer, Local, type ResolvedTrace } from "../layer.ts"
import { expand, fill, Names } from "../names.ts"
import { labels } from "../phrase.ts"
import { narratorMessages, projectModelTranscript } from "../projection.ts"
import { Rejected } from "../rejected.ts"
import { requestDetailed, type Ask, type Common, type DetailedRequest } from "../request.ts"
import { openHandle, invocationCadence, type PreparedInvocation } from "../agents/index.ts"
import { roleForWork, type ResolvedAgents } from "../story-agents.ts"
import { ExecutionMode } from "../plan.ts"
import { compileState, type CompiledState } from "../state.ts"
import { KnotId, type ProjectedStorybookKnot } from "../storybook.ts"
import type { OmittedItem, SourceRef, WireErrorInfo } from "../trace.ts"
import { CapabilityError, tryCapability } from "./env.ts"
import { breakpointed, traceSource, enrichSourceWhen, prepareHat, sourceForDelivery } from "./prompt-parts.ts"
import { branchOf, TranscriptTurn } from "./transcript.ts"

export interface NarrateDocumentInput {
  agents?: ResolvedAgents
  execution?: ExecutionMode
  card: Card
  compiledState?: CompiledState
  resolvedTrace: ResolvedTrace
  hat?: Hat
  /** The connection's say on what the wire takes. */
  wire: { format?: Format; prefill?: boolean; reasoningBack?: boolean }
  state: Paths
  history: readonly Msg[]
  /** What this turn's own action told before its prose (its pre's narrative): the prose is written knowing it. */
  interlude?: readonly string[]
  told: readonly DeliverySnapshot[]
  recalledNotes?: readonly { readonly key: string; readonly text: string }[]
  externalEvidence?: readonly ExternalEvidence[] // untrusted reference, in a block of its own
  storybook?: readonly ProjectedStorybookKnot[]
  stateText?: string
  motifs?: readonly string[]
  input: Input
  events?: readonly string[]
  packNames?: Readonly<Record<string, string>>
  extraOmitted?: readonly OmittedItem[]
}

/** The narrate document as a call hands it to its provider: its messages carry their zones (provider cache.ts
 *  `zoned`), which the provider compiles into the request it sends and reports through `onSend`. */
export interface NarrateDocument extends DetailedRequest {
  wireError?: WireErrorInfo
}

/** The materials of a request as it goes out: its cache compiles from the connection's setting and the cadence the call
 *  runs under (provider cache.ts). */
export interface NarratePromptInput extends NarrateDocumentInput {
  wire: NarrateDocumentInput["wire"] & { cache?: CacheMode; cadence: CallCadence }
}

export interface CompiledPrompt extends NarrateDocument {
  wiredMessages: Message[]
  /** `"off"` when the request writes no cache (provider cache.ts `CompiledCache.off`). */
  cache?: "off"
}

/** The narrate document for a design-time preview or a caller outside any story: what a call would send, compiled by the
 *  provider's own pure compile (cache.ts `compileCache`) at the cadence the wire names. A call never takes this: it
 *  hands `assembleNarrate`'s document to its provider, which compiles it once. */
const narrateInvocation = (o: NarrateDocumentInput) =>
  openHandle(roleForWork("narrate", o.agents)).prepare("narrate", { execution: o.execution, hat: o.hat })

export const compileNarrate = (o: NarratePromptInput): CompiledPrompt => {
  const invocation = narrateInvocation(o)
  const { prefill, ...doc } = assembleNarrate(o, invocation)
  const { format, cache: setting } = o.wire
  const cadence = invocationCadence(invocation.contract.cadence, o.wire.cadence, invocation.execution)
  const sent = compileCache({ format, setting, cadence, wrapped: !!doc.wrap }, doc.messages)
  return {
    ...doc,
    messages: sent.messages,
    wiredMessages: format ? wire(format, sent.messages, prefill) : sent.messages,
    traces: breakpointed(doc.traces, sent.breakpoints),
    ...(doc.wrap && {
      wrap: { ...doc.wrap, messages: compileCache({ cadence, wrapped: true }, doc.wrap.messages).messages },
    }),
    ...(sent.off && { cache: "off" as const }),
  }
}

/** The narrate document, assembled the same for a story's turn, a design-time preview and a caller outside any story;
 *  `prefill`: what the wire takes it under (a refused prefill is the document's `wireError`, and goes out as written). */
export const assembleNarrate = (
  o: NarrateDocumentInput,
  invocation = narrateInvocation(o),
): NarrateDocument & { prefill?: boolean | undefined } => {
  const { card, resolvedTrace: RT, wire: w, state } = o
  const agent = invocation.execution === "agent"
  const hat = invocation.hat
  const R = RT.resolved
  const cardId = card.id
  const by = labels(o.compiledState ?? compileState(card.state))

  const withSource = (items: typeof R.frame, sources: readonly SourceRef[]): HeadInput[] =>
    items.map((f, i) => ({ ...f, source: sources[i] }))
  const frameInputs = withSource(R.frame, RT.sources.frame)
  const tailInputs = withSource(R.tail, RT.sources.tail)
  const rawFiction = card.fiction.map((f) => ({
    ...f,
    from: "card" as const,
    source: {
      kind: "card" as const,
      cardId,
      fragmentId: f.id,
      path: `fiction.${f.id}`,
      label: f.label ?? f.id,
      ...(f.text !== undefined && { rawText: f.text }),
    } satisfies SourceRef,
  }))
  const fictionInputs: HeadInput[] = fill(rawFiction, R.names)

  const at = staged({ frame: frameInputs, standing: R.standing, tail: tailInputs }, state)
  const evalFiction = evaluateHead(fictionInputs, { state })

  const enrichKept = (items: Slotted[]): Slotted[] =>
    items.map((m) =>
      m.source?.when ? { ...m, source: enrichSourceWhen(m.source, m.source.when, true, state, by, []) } : m,
    )

  const omittedFromHead = (
    category: "frame" | "tail" | "fiction",
    items: ReturnType<typeof evaluateHead>["omitted"],
  ): OmittedItem[] =>
    items.map(({ fragment: f, reason, when }) => {
      const baseSrc: SourceRef = f.source ?? {
        kind: f.persona ? "persona" : category === "fiction" ? "card" : "pack",
        ...(category === "fiction" && { cardId }),
        fragmentId: f.id,
        label: f.label ?? f.id,
        path: `${category}.${f.id}`,
        ...(f.text !== undefined && { rawText: f.text }),
      }
      const source = when ? enrichSourceWhen(baseSrc, when, false, state, by, []) : baseSrc
      return {
        category,
        id: f.id,
        ...(f.label && { label: f.label }),
        reason,
        ...(f.text !== undefined && { preview: f.text }),
        source,
      }
    })

  const prepHat = hat ? prepareHat(hat, R.names) : undefined

  const keptFrame = enrichKept(at.frame)
  const keptTail = enrichKept(at.tail)
  const keptFiction = enrichKept(evalFiction.kept)

  // Only attach a template when it reproduces the frozen delivery. A resident snapshot may predate an editor change.
  const lore = new Map(activeLore(card).map((entry) => [entry.id, entry]))
  const rawDelivery = (d: DeliverySnapshot) => {
    const id = d.resourceId.slice(d.source.length + 1)
    if (d.source === "pack") {
      const source = RT.sources.entries[id]
      const raw = source?.rawText
      return raw && raw !== d.text && expand(raw, R.names) === d.text ? raw : undefined
    }
    const [entryId, section] = id.split("#")
    const entry = lore.get(entryId)
    if (!entry) return undefined
    if (section) {
      const raw = entry.sections?.find((s) => s.id === section)?.text
      return raw && raw !== d.text && expand(raw, R.names) === d.text ? raw : undefined
    }
    let offset = 0
    for (const [i, raw] of entry.layers.entries()) {
      const expanded = expand(raw, R.names)
      if (!d.text.startsWith(expanded, offset)) return undefined
      offset += expanded.length
      if (offset === d.text.length) {
        const template = entry.layers.slice(0, i + 1).join("\n\n")
        return template !== d.text ? template : undefined
      }
      if (!d.text.startsWith("\n\n", offset)) return undefined
      offset += 2
    }
    return undefined
  }
  // A reword owns the bodies delivered on that turn, even if an editor has since moved them to the head or tail.
  const frozen = new Set(o.told.map((d) => d.resourceId))
  const useLive = (m: Slotted) => !m.source?.resourceId || !frozen.has(m.source.resourceId)
  const ask: Ask = {
    stage: "narrate",
    agent,
    fiction: keptFiction,
    history: o.history,
    ...(o.interlude?.length && { interlude: o.interlude }),
    told: [
      ...o.told.map((d) => ({
        title: d.title,
        text: d.text,
        sourceRef: sourceForDelivery(cardId, d, o.packNames, rawDelivery(d)),
      })),
      ...(o.recalledNotes ?? []).map((n) => ({
        title: n.key,
        text: n.text,
        sourceRef: { kind: "story" as const, label: n.key, path: `notes.${n.key}` },
      })),
    ],
    ...(o.externalEvidence?.length && { external: o.externalEvidence }),
    state: o.stateText,
    ...(o.storybook?.length && { storybook: o.storybook }),
    ...(o.motifs?.length && { motifs: o.motifs }),
  }
  const common: Common = {
    cardId,
    frame: keptFrame.filter(useLive),
    tail: keptTail.filter(useLive),
    input: o.input,
  }
  const detailed = invocation.document(
    requestDetailed(common, ask, {
      reasoningBack: w.reasoningBack,
      ...(prepHat && { hat: prepHat.hat, hatSources: prepHat.sources }),
    }),
  )
  const messages = detailed.messages
  let prefill: boolean | undefined
  let wireError: WireErrorInfo | undefined
  const toolPrefill = hat?.deliver === "tool" && messages.at(-1)?.role === "assistant"
  const toolPrefillMessage =
    "request ends in an assistant message, and hat deliver: tool cannot end in an assistant prefill: end the hat's tail in a user or system message"
  const prefillError = (message: string): WireErrorInfo => {
    const messageIndex = Math.max(0, messages.length - 1)
    const lastTrace = detailed.traces[messageIndex]
    const source = lastTrace?.spans[0]?.source ?? lastTrace?.source
    return {
      code: "prefill_disallowed",
      message,
      messageIndex,
      ...(w.format && { format: w.format }),
      ...(source && { source: traceSource(source) }),
    }
  }
  if (!w.format) {
    if (toolPrefill) wireError = prefillError(toolPrefillMessage)
  } else {
    let wiredMessages: Message[]
    try {
      prefill = toolPrefill ? false : w.prefill
      wiredMessages = wire(w.format, messages, prefill)
    } catch (err) {
      prefill = true
      wiredMessages = wire(w.format, messages, true)
      wireError = prefillError(toolPrefill ? toolPrefillMessage : err instanceof Error ? err.message : String(err))
    }
    // wire() leaves out a message anthropic would get empty (signedOnly): it has no wired role, the rest keep their order
    let j = 0
    detailed.traces.forEach((tr, i) => {
      const m = messages[i]
      if (w.format === "anthropic" && m && !signedOnly(m)) return
      const wm = wiredMessages[j++]
      if (wm) tr.wiredRole = wm.role
    })
  }

  return {
    messages,
    ...(prefill !== undefined && { prefill }),
    traces: detailed.traces,
    omitted: [
      ...RT.omitted,
      ...(o.extraOmitted ?? []),
      ...omittedFromHead("frame", at.omitted.frame),
      ...omittedFromHead("tail", at.omitted.tail),
      ...omittedFromHead("fiction", evalFiction.omitted),
      ...(prepHat?.omitted ?? []),
      ...detailed.omitted,
    ],
    ...(wireError && { wireError }),
    ...(detailed.tool && { tool: detailed.tool }),
    ...(detailed.wrap && { wrap: detailed.wrap }),
  }
}

/** One message of a standing context: a frame or tail item, as an outside caller writes it or the layer evaluates it. */
export const StandingMessage = Schema.Struct({
  role: Schema.Literals(["system", "user", "assistant"]),
  text: Schema.String,
  id: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
})

/** The player's line a stage reads beside the scene, and its note (the player's direction). */
export const PlayerLine = PromptInput

/** What an off-stage document stands on: the frame and tail at the scene's state (a story's, fragment.ts `staged`),
 *  the player's line, and the names a worn hat's texts are filled from. Every part may be absent. */
export const OffstageContext = Schema.Struct({
  frame: Schema.optionalKey(Schema.Array(StandingMessage)),
  tail: Schema.optionalKey(Schema.Array(StandingMessage)),
  input: Schema.optionalKey(PlayerLine),
  names: Schema.optionalKey(Names),
})
export type OffstageContext = typeof OffstageContext.Type

export type OffstageDocument = Pick<DetailedRequest, "messages" | "traces" | "omitted">
export type PromptDocument = readonly Message[] | OffstageDocument

interface OffstagePromptInput extends OffstageContext {
  readonly ask: Ask
  readonly hat?: Hat | undefined
  readonly wire?: { readonly reasoningBack?: boolean | undefined }
}

/** The handle has already projected the Hat against the work's delivery contract. */
const compileOffstage = (o: OffstagePromptInput): DetailedRequest => {
  const prepHat = o.hat ? prepareHat(o.hat, o.names ?? {}) : undefined
  const detailed = requestDetailed(
    {
      frame: o.frame ?? [],
      tail: o.tail,
      input: o.input ?? { text: "" },
    },
    o.ask,
    {
      reasoningBack: o.wire?.reasoningBack,
      ...(prepHat && { hat: prepHat.hat, hatSources: prepHat.sources }),
    },
  )
  return {
    messages: detailed.messages,
    traces: detailed.traces,
    omitted: [...(prepHat?.omitted ?? []), ...detailed.omitted],
  }
}

/** A stage's document for the model that reads it: that model's hat (by `hatOf`) and wire say. */
export const offstageFor =
  (context: OffstageContext, hatOf: (id: string) => Hat | undefined) =>
  (ask: Ask) =>
  (model: Model, invocation?: DocumentProjection): OffstageDocument => {
    const hat = invocation ? invocation.hat : model.hat !== undefined ? hatOf(model.hat) : undefined
    const document = compileOffstage({ ...context, ask, hat, wire: model })
    return invocation ? invocation.document(document) : document
  }

export type DocumentProjection = Pick<PreparedInvocation, "hat" | "document">

/** A stage's document over a standing context that moves with the state (a story's, pipeline/bind.ts): the frame at
 *  `state`, the input, the stage's ask. */
export type OffstageAsk = (
  state: Paths,
  input: Input,
  ask: Ask,
) => (model: Model, invocation?: DocumentProjection) => OffstageDocument

/** The standing context an off-stage stage reads at `state`: the frame and tail evaluated there and the layer's names,
 *  with `input` when given separately from a scene. */
export const standingContextOf = (resolved: Assembly["resolved"], state: Paths, input?: Input): OffstageContext => ({
  ...staged(resolved, state),
  ...(input !== undefined && { input }),
  names: resolved.names,
})

/** A stage's document over an assembled card: the frame at the state the stage reads, the player's line, then the
 *  stage's own ask, for the model that reads it. */
export const offstageOver =
  (A: Pick<Assembly, "resolved">, hatOf: (id: string) => Hat | undefined): OffstageAsk =>
  (state, input, ask) =>
    offstageFor(standingContextOf(A.resolved, state, input), hatOf)(ask)

/** The player's rows on a card: their pack, their local row, their persona. */
export const StoryRows = Schema.Struct({
  pack: Schema.optionalKey(Layer),
  local: Schema.optionalKey(Local),
  persona: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        name: Schema.String,
        text: Schema.String,
        yields: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
})

/** A lore body as it was delivered: frozen at its revision. */
export const Delivery = Schema.Struct({
  resourceId: ResourceId,
  revision: Schema.String,
  title: Schema.String,
  text: Schema.String,
  source: Schema.Literals(["card", "pack"]),
  residency: Schema.Literals(["permanent", "window", "turn"]),
  superseded: Schema.optionalKey(Schema.String),
})

/** The narrate document's materials: a card under the player's rows, the scene's condition scope and state text, the
 *  history the narrator reads, what was delivered and recalled for this turn, and the player's line. The model's hat
 *  and wire say, when the caller knows them. */
export const NarratePromptRequest = Schema.Struct({
  execution: Schema.optionalKey(ExecutionMode),
  card: Card,
  rows: Schema.optionalKey(StoryRows),
  /** The condition scope (`state`, `derived`, `meta`, `lore`) the card's `when`s read; `{ state }` at the
   *  card's initial state when absent. */
  context: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  stateText: Schema.optionalKey(Schema.String),
  history: Schema.optionalKey(
    Schema.Array(Schema.Struct({ role: Schema.Literals(["user", "assistant"]), text: Schema.String })),
  ),
  /** Structured turn history (`TranscriptTurn[]`, the same shape `lookup`, `dream`, and `inMemoryContextPort` take):
   *  exchanges and silent `told` steps fold into `<world_interlude>` in order. Mutually exclusive with `history`. */
  turns: Schema.optionalKey(Schema.Array(TranscriptTurn)),
  /** What the turn's own action told before its prose, in its creator's words. */
  interlude: Schema.optionalKey(Schema.Array(Schema.String)),
  told: Schema.optionalKey(Schema.Array(Delivery)),
  recalledNotes: Schema.optionalKey(Schema.Array(Schema.Struct({ key: Schema.String, text: Schema.String }))),
  externalEvidence: Schema.optionalKey(Schema.Array(ExternalEvidence)),
  storybook: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: KnotId, title: Schema.String, text: Schema.String, rawText: Schema.String })),
  ),
  motifs: Schema.optionalKey(Schema.Array(Schema.String)),
  input: TurnInput,
  events: Schema.optionalKey(Schema.Array(Schema.String)),
  hat: Schema.optionalKey(Hat),
  wire: Schema.optionalKey(
    Schema.Struct({
      format: Schema.optionalKey(Schema.Literals(["anthropic", "openai-compatible", "gemini"])),
      prefill: Schema.optionalKey(Schema.Boolean),
      reasoningBack: Schema.optionalKey(Schema.Boolean),
      cache: Schema.optionalKey(Schema.Literals(["5m", "1h", "off"])),
      /** How the call runs: alone (`oneshot`, the default), in a short loop (`burst`), or in a story's session. */
      cadence: Schema.optionalKey(Schema.Literals(["oneshot", "burst", "session"])),
    }),
  ),
})
export type NarratePromptRequest = typeof NarratePromptRequest.Type

/** The narrate document's materials as assembled (a story's own): the hat and wire are the model's. */
export type NarratePrompt = Omit<NarratePromptInput, "hat" | "wire"> & { lore?: Assembly["lore"] }

/** The assembled materials of a request; a story's pass through. */
export const narratePromptOf = (r: Omit<NarratePromptRequest, "hat" | "wire"> | NarratePrompt): NarratePrompt => {
  if ("resolvedTrace" in r) return r
  if (r.history !== undefined && r.turns !== undefined)
    throw new Rejected({ message: "narrate prompt takes either history or turns, not both" })
  const { logic: _logic, ...card } = r.card // the card's code shapes state, never the document
  const A = assemble(prepareCard(card, 0), r.rows ?? {})
  const history =
    r.turns !== undefined ? narratorMessages(projectModelTranscript(branchOf(r.turns))) : (r.history ?? [])
  return {
    card: A.prepared.card,
    ...(r.execution && { execution: r.execution }),
    compiledState: A.prepared.state,
    resolvedTrace: A.trace,
    lore: A.lore,
    state: r.context ?? { state: A.prepared.state.initial },
    history,
    ...(r.interlude && { interlude: r.interlude }),
    told: r.told ?? [],
    ...(r.recalledNotes && { recalledNotes: r.recalledNotes }),
    ...(r.externalEvidence && { externalEvidence: r.externalEvidence }),
    ...(r.storybook && { storybook: r.storybook }),
    ...(r.stateText !== undefined && { stateText: r.stateText }),
    ...(r.motifs && { motifs: r.motifs }),
    input: r.input,
    ...(r.events && { events: r.events }),
    packNames: A.packNames,
  }
}

/** The narrate document for a request, with no model asked, at the cadence its wire names (else `cadence`). */
export const compilePrompt = (r: NarratePromptRequest, cadence: CallCadence = "oneshot"): CompiledPrompt =>
  compileNarrate({
    ...narratePromptOf(r),
    ...(r.hat && { hat: r.hat }),
    wire: { ...r.wire, cadence: r.wire?.cadence ?? cadence },
  })

/** The narrate document for a request (compiler.ts `prompt/narrate`), at the cadence the call runs at when its wire
 *  names none (a lone call's, `oneshot`, unless the caller says). No model is asked. */
export const narrateDocument = (request: NarratePromptRequest): Effect.Effect<CompiledPrompt, CapabilityError> =>
  Effect.flatMap(CallCadenceRef, (cadence) =>
    tryCapability("prompt", "rejected", () => compilePrompt(request, cadence)),
  )
