// PromptCompiler: the documents a model reads, compiled with no model and no story. `assembleNarrate` is the one narrate
// assembly, zoned as a call hands it to its provider; `compileNarrate` the request it makes, as the design-time Prompt
// Tree and an outside caller read it; `compileOffstage` the document of every other stage (lookup, direct, polish,
// record and its theaters) over the standing context it is given.
import { compileCache, type CacheMode, type CallCadence } from "@effect-tavern/provider/src/cache.ts"
import type { Effort, Message, Model } from "@effect-tavern/provider/src/call.ts"
import { signedOnly, wire } from "@effect-tavern/provider/src/messages.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { Schema } from "effect"
import type { Assembly } from "../assembly.ts"
import { activeLore, type Card } from "../card.ts"
import { type State as Paths } from "../cond.ts"
import type { ChronicleEntry } from "../context-engine/chronicle.ts"
import type { RecalledTurn } from "../context-engine/recalled-history.ts"
import type { DeliverySnapshot } from "../context.ts"
import { evaluateHead, staged, type Hat, type HeadInput, type Msg, type Slotted } from "../fragment.ts"
import { PromptInput } from "../prompt-input.ts"
import type { ExternalEvidence } from "../external-evidence.ts"
import type { Input } from "../journal.ts"
import type { ResolvedTrace } from "../layer.ts"
import { expand, fill, Names } from "../names.ts"
import { labels } from "../phrase.ts"
import type { DetailedRequest } from "../hat-request.ts"
import { requestDetailed, type Ask, type Common } from "../request.ts"
import { openHandle, invocationCadence, type CapabilityPack, type PreparedInvocation } from "../agents/index.ts"
import { roleForWork, storyGrants, type ResolvedAgents } from "../story-agents.ts"
import type { ExecutionMode } from "../plan.ts"
import { compileState, type CompiledState } from "../state.ts"
import type { ProjectedStorybookKnot } from "../storybook.ts"
import type { OmittedItem, SourceRef, WireErrorInfo } from "../trace.ts"
import { breakpointed, traceSource, enrichSourceWhen, prepareHat, sourceForDelivery } from "./prompt-parts.ts"

export interface NarrateDocumentInput {
  agents?: ResolvedAgents
  execution?: ExecutionMode
  card: Card
  compiledState?: CompiledState
  resolvedTrace: ResolvedTrace
  hat?: Hat
  /** The connection's say on what the wire takes. */
  wire: { format?: Format; model?: string | undefined; prefill?: boolean; reasoningBack?: boolean }
  state: Paths
  chronicle?: readonly ChronicleEntry[]
  history: readonly Msg[]
  /** What this turn's own action told before its prose (its pre's narrative): the prose is written knowing it. */
  interlude?: readonly string[]
  told: readonly DeliverySnapshot[]
  recalledNotes?: readonly { readonly key: string; readonly text: string }[]
  externalEvidence?: readonly ExternalEvidence[] // untrusted reference, in a block of its own
  recalledHistory?: readonly RecalledTurn[] // earlier turns word for word, in a block of their own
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

/** How the role that asks works here: in one request or a loop, what the loop may use, and its effort when the role sets
 *  one (the model's own otherwise). */
export interface CompiledWork {
  readonly execution: ExecutionMode
  readonly capabilities: readonly CapabilityPack[]
  readonly effort?: Effort
}
export const workFacts = ({ execution, capabilities, effort }: PreparedInvocation): CompiledWork => ({
  execution,
  capabilities: [...capabilities],
  ...(effort && { effort }),
})

export interface CompiledPrompt extends NarrateDocument, CompiledWork {
  wiredMessages: Message[]
  /** `"off"` when the request writes no cache (provider cache.ts `CompiledCache.off`). */
  cache?: "off"
}

/** The narrate document for a design-time preview or a caller outside any story: what a call would send, compiled by the
 *  provider's own pure compile (cache.ts `compileCache`) at the cadence the wire names. A call never takes this: it
 *  hands `assembleNarrate`'s document to its provider, which compiles it once. */
const narrateInvocation = (o: NarrateDocumentInput) =>
  openHandle(roleForWork("narrate", o.agents), storyGrants("narrate", false)).prepare("narrate", {
    execution: o.execution,
    hat: o.hat,
  })

export const compileNarrate = (o: NarratePromptInput, invocation = narrateInvocation(o)): CompiledPrompt => {
  const { prefill, ...doc } = assembleNarrate(o, invocation)
  const { format, cache: setting } = o.wire
  const cadence = invocationCadence(invocation.contract.cadence, o.wire.cadence, invocation.execution)
  const sent = compileCache({ format, setting, cadence, wrapped: !!doc.wrap }, doc.messages)
  return {
    ...doc,
    ...workFacts(invocation),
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
    ...(o.chronicle?.length && { chronicle: o.chronicle }),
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
    ...(o.recalledHistory?.length && { recalledHistory: o.recalledHistory }),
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
  const detailed = requestDetailed(common, ask, {
    reasoningBack: w.reasoningBack,
    ...(w.format && { format: w.format }),
    ...(w.model !== undefined && { model: w.model }),
    layout: invocation.layout,
    omitted: invocation.omitted,
    ...(prepHat && { hat: prepHat.hat, hatSources: prepHat.sources }),
  })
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
  readonly invocation: DocumentProjection
  readonly wire?: { readonly reasoningBack?: boolean | undefined }
}

/** The handle has already projected the Hat against the work's delivery contract. */
const compileOffstage = (o: OffstagePromptInput): DetailedRequest => {
  const { hat, layout, omitted } = o.invocation
  const prepHat = hat ? prepareHat(hat, o.names ?? {}) : undefined
  const detailed = requestDetailed(
    {
      frame: o.frame ?? [],
      tail: o.tail,
      input: o.input ?? { text: "" },
    },
    o.ask,
    {
      reasoningBack: o.wire?.reasoningBack,
      layout,
      omitted,
      ...(prepHat && { hat: prepHat.hat, hatSources: prepHat.sources }),
    },
  )
  return {
    messages: detailed.messages,
    traces: detailed.traces,
    omitted: [...(prepHat?.omitted ?? []), ...detailed.omitted],
  }
}

export type DocumentProjection = Pick<PreparedInvocation, "hat" | "layout" | "omitted">

/** A stage's document for the model that reads it, as the role that asks lays it out and wears its hat. */
export const offstageFor =
  (context: OffstageContext) =>
  (ask: Ask) =>
  (model: Model, invocation: DocumentProjection): OffstageDocument =>
    compileOffstage({ ...context, ask, invocation, wire: model })

/** A stage's document over a standing context that moves with the state (a story's, pipeline/bind.ts): the frame at
 *  `state`, the input, the stage's ask. */
export type OffstageAsk = (
  state: Paths,
  input: Input,
  ask: Ask,
) => (model: Model, invocation: DocumentProjection) => OffstageDocument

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
  (A: Pick<Assembly, "resolved">): OffstageAsk =>
  (state, input, ask) =>
    offstageFor(standingContextOf(A.resolved, state, input))(ask)
