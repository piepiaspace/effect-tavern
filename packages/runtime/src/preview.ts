import { withLoreOffers } from "./lore-delivery.ts"
import { compileNarrate } from "./capabilities/prompt.ts"
import { evaluateCondition, traceSource } from "./capabilities/prompt-parts.ts"
import { CardId, NodeId, type ResourceId, type StoryId, entryResourceId } from "./ids.ts"
import { activeLore } from "./card.ts"
// The design-time Prompt Tree preview (facets: hat, card, story). Real play and `previewNarrate` assemble the narrate
// document through PromptCompiler's `compileNarrate` (capabilities/prompt.ts), so head (<standing_context>,
// <fiction>), hat, history, turn and tail are identical.
import type { CacheMode, Message } from "@effect-tavern/provider/src/call.ts"
import { signedOnly } from "@effect-tavern/provider/src/messages.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { shownGreeting, type Card } from "./card.ts"
import { cardConds } from "./card-slots.ts"
import { type Cond, type State as Paths } from "./cond.ts"
import {
  catalogBlock,
  contextLookup,
  freeze,
  latest,
  loreResource,
  resourcesAt,
  policy as policyDefaults,
  sectionResources,
  type DeliverySnapshot,
  type Resource,
} from "./context.ts"
import { openTurn, recallable } from "./context-engine/pre-turn.ts"
import { derivedFor, makeTurnMemoCore, type TurnMemoCore } from "./derived.ts"
import { assemble, preparedOf, type PreparedCard } from "./assembly.ts"
import { type Hat, type Msg } from "./fragment.ts"
import { type Input, type Turn } from "./journal.ts"
import { type PackEntry, type Rows } from "./layer.ts"
import { type Disclosure, type Lore } from "./lore.ts"
import { expand, expandInput, unfilled, type Names } from "./names.ts"
import { conditionChildren, unlockPath, unlocks } from "./paths.ts"
import { boundaryIndex } from "./projection.ts"
import { windowBudget, type WindowBudget, type WindowView } from "./budget.ts"
import { inputComposition, nonHistoryTokens, type InputComposition } from "./composition.ts"
import { windowView } from "./window-cost.ts"
import { labels } from "./phrase.ts"
import { echoEnabled } from "./pipeline/motifs.ts"
import { applyPatch, fieldLabel, getAtPointer, type FieldKind } from "./state.ts"
import { projectedStorybook } from "./storybook.ts"
import type { Schema } from "effect"
import {
  type ConditionDetail,
  type DeliveryToolTrace,
  type MessageTrace,
  type WrapTrace,
  type OmittedItem,
  type SourceRef,
  type WireErrorInfo,
} from "./trace.ts"

export * from "./trace.ts"

export interface PreviewConnectionMeta {
  format?: Format
  prefill: boolean
  tools?: boolean
  deliver?: "text" | "tool"
  toolChoice?: Hat["toolChoice"]
  /** Tool delivery: the delivery tool as it goes out, each field's source (under wrap the description holds the context). */
  tool?: DeliveryToolTrace
  /** The hat wraps narrate's context into its delivery tool (#220): `messages` is the outer shell, the result's `wrap`
   *  the wrapped messages, and the prefix cache is off. */
  wrap?: true
  reasoningBack: boolean
  cache?: CacheMode
  contextTokens?: number
  providerId?: string
  providerName?: string
  modelId?: string
  hatId?: string
  hatName?: string
  routingSource?: "stage" | "default" | "env" | "none"
}

export interface ResourceSectionView {
  resourceId: ResourceId
  sectionId: string
  title: string
  text: string
  inCatalog: boolean
  deliveredThisTurn: boolean
  resident: boolean
  supersededRevision?: string
}

export type ResidencyStatus = "none" | "resident_in_window" | "resident_permanent" | "delivered_this_turn"

export interface ResourceEntryView {
  resourceId: ResourceId
  origin: "card" | "pack"
  title: string
  summary?: string
  text: string
  access: { model: boolean; player: boolean }
  activation: "always" | "on_demand"
  residency: "permanent" | "window" | "turn"
  unlockedLayer: number
  totalLayers: number
  residencyStatus: ResidencyStatus
  residentRevision?: string
  supersededRevision?: string
  fellOutOfWindow: boolean
  windowOpen: boolean
  windowNextLayer?: number
  inCatalog: boolean
  modelSelectable: boolean
  playerSelectable: boolean
  simulatedRead: boolean
  playerInvoked: boolean
  sections: readonly ResourceSectionView[]
  unlockGates: readonly { path: string; expr: string; passed: boolean; details: readonly ConditionDetail[] }[]
  offerGate?: { path: string; expr: string; passed: boolean; details: readonly ConditionDetail[] }
  layers?: readonly { layer: number; text: string; unlocked: boolean }[]
  source: SourceRef
}

export interface PreviewDiagnostic {
  level: "info" | "warn" | "error"
  code:
    | "terminal_node"
    | "deliver_needs_tools"
    | "hat_needs_tools"
    | "reasoning_unsigned"
    | "invalid_invoke"
    | "connection_unavailable"
    | "invalid_read"
    | "unfilled_holes"
    | "layer_dropped"
  message: string
  detail?: string
  holes?: readonly string[]
  source?: SourceRef
}

/** What the lookup is assumed to have done: a preview never runs it. */
interface Assumed {
  assumedReads?: readonly string[]
}

/** One of three nesting facets, each adding materials to the one before: the hat alone, a card at an opening, a
 *  story's node. */
export type PreviewNarrateInput = {
  hat?: Hat
  connection: Omit<PreviewConnectionMeta, "toolChoice" | "tool" | "wrap">
  /** The recent transcript's budget at what the request carries beside its history (library.ts: the narrate model's
   *  and the player's); absent, the connection's context alone, with no ceiling of the player's. */
  budget?: (nonHistory: number) => WindowBudget
  input?: Input
} & (
  | { facet: "hat" }
  | ({
      facet: "card"
      card: Card | PreparedCard
      cardId?: CardId
      rows: Rows
      packNames?: Readonly<Record<string, string>>
      greetingIndex?: number | null
      fields?: Record<string, Schema.Json>
      events?: readonly string[]
    } & Assumed)
  | ({
      facet: "story"
      card: Card | PreparedCard
      memo?: TurnMemoCore // the story's own (an open session's), whose settlements the preview reads
      cardId?: CardId
      rows: Rows
      packNames?: Readonly<Record<string, string>>
      storyId: StoryId
      nodeId: NodeId | null
      storyPath: readonly Turn[]
      branchHead: NodeId | null
    } & Assumed)
)

/** The cut every facet shares: the narrate request as assembled and as wired, what was left out, what a send would trip on. */
export interface PreviewCut {
  connection: PreviewConnectionMeta
  messages: readonly Message[]
  /** Absent: the wire rewrote nothing, the SDK gets `messages` as they are. */
  wiredMessages?: readonly Message[]
  traces: readonly MessageTrace[]
  omitted: readonly OmittedItem[]
  wireError?: WireErrorInfo
  /** Under the hat's wrap: the wrapped messages as they would have been sent, their traces and their sections in
   *  `connection.tool.description` (trace.ts `WrapTrace`). */
  wrap?: WrapTrace & { messages: readonly Message[] }
  /** What the request carries, part by part, estimated (composition.ts): what a call's real usage is read beside. */
  input: InputComposition
  diagnostics: readonly PreviewDiagnostic[]
}

export interface PreviewFieldView {
  path: string
  label: string
  type: FieldKind
  hidden: boolean
  start: boolean
  min?: number
  max?: number
  options?: readonly Schema.Json[]
  value: unknown
  initial: unknown
}

/** What a card adds to the cut, at an opening or at a story's node. */
export interface PreviewCardPart {
  card: { id: string; title: string }
  resources: readonly ResourceEntryView[]
  upstream: {
    lookup: {
      /** `not_applicable`: nothing on the card or its layers could ever be read (`lookupReachable`). */
      status: "skipped_in_preview" | "simulated_assumed" | "not_applicable"
      complete: boolean
      catalogCount: number
      readableIds: readonly string[]
      assumedReads: readonly string[]
      rejectedReads: readonly { resourceId: string; message: string }[]
    }
  }
  /** The state the request read, per declared field. */
  fields: readonly PreviewFieldView[]
}

export type PreviewNarrateResult = PreviewCut &
  (
    | { facet: "hat" }
    | (PreviewCardPart & {
        facet: "card"
        opening: {
          greetings: readonly { index: number; label: string; noteOnly: boolean }[]
          greetingIndex: number | null
          eventOptions: readonly string[]
        }
      })
    | (PreviewCardPart & {
        facet: "story"
        story: {
          storyId: StoryId
          nodeId: NodeId | null
          branchHead: NodeId | null
          turnCount: number
          /** The window as the next turn here cuts it, over the request's whole cost beside its history. */
          window: Required<WindowView>
          settlementFailed: boolean
        }
      })
  )

const plainText = (m: Message | undefined): string => {
  if (!m) return ""
  if (typeof m.content === "string") return m.content
  return m.content
    .map((p) => {
      if ("text" in p && typeof p.text === "string") return p.text
      if (p.type === "tool-result" && "value" in p.output && typeof p.output.value === "string") return p.output.value
      return ""
    })
    .filter(Boolean)
    .join("\n")
}
const unlessShown = (source: SourceRef, shown: string | undefined) =>
  source.rawText === shown ? traceSource(source) : source
/** The preview's body sends a text once: a raw template equal to the text it is shown as (the span's slice, the
 *  omitted item's preview) is the same characters again, and the client offers the raw view only when they differ. */
const shownOnce = (traces: readonly MessageTrace[], messages: readonly Message[], omitted: readonly OmittedItem[]) => ({
  traces: traces.map((tr) => {
    const text = plainText(messages[tr.index])
    return {
      ...tr,
      ...(tr.source && { source: unlessShown(tr.source, text) }),
      spans: tr.spans.map((sp) => ({ ...sp, source: unlessShown(sp.source, text.slice(sp.start, sp.end)) })),
    }
  }),
  omitted: omitted.map((o) => ({ ...o, source: unlessShown(o.source, o.preview) })),
})

/** Events available to simulate in the preview. */
const eventOptions = (card: Card): string[] => {
  const events = new Set<string>()
  for (const g of card.greetings) for (const ev of g.events ?? []) events.add(ev)
  const collect = (c: Cond) => {
    if ("event" in c) events.add(c.event)
    else for (const [, child] of conditionChildren("", c)) collect(child)
  }
  for (const [, c] of cardConds(card)) collect(c)
  return [...events]
}

export const staticGreetingTurn = (
  card: Card,
  names: Names,
  greetingIndex: number,
): {
  turn?: Turn
  patches?: (typeof card.greetings)[number]["patches"]
  events?: (typeof card.greetings)[number]["events"]
  note?: string
} => {
  const g = card.greetings[greetingIndex]
  if (!g) return {}
  const note = g.note?.trim() ? expand(g.note, names) : ""
  if (g.text?.trim() && !note) {
    const text = expand(g.text, names)
    const turn: Turn = {
      id: NodeId.make(0),
      parent: null,
      seed: 0,
      input: { text: "" },
      read: [],
      deliveries: [],
      proseStatus: "supplied",
      reply: [{ type: "text", text }],
      ...((g.patches?.length || g.events?.length) && { pre: { patches: g.patches ?? [], events: g.events ?? [] } }),
      theaters: {},
    }
    return { turn }
  }
  return { patches: g.patches, events: g.events, note: note || undefined }
}

const lookupReachable = (
  L: Lore<Paths, readonly string[]>,
  packs: readonly PackEntry[],
  state: Parameters<typeof resourcesAt>[0]["state"],
): boolean => {
  const resources = resourcesAt({
    lore: L,
    state,
    seen: L.entries.map((e) => ({ id: e.id, layer: e.layers.length })),
    packs,
  })
  const invoked = resources.filter((r) => r.access.player && !r.access.model && !r.position)
  return (
    contextLookup(
      resources,
      invoked.map((r) => freeze(r)),
    ).readable().length > 0
  )
}

/** What a preview that names no card assembles on: the hat, the trial input and the harness's own lines are all it has. */
const NO_CARD: Card = {
  id: CardId.make("_preview"),
  title: "",
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
}

export const previewNarrate = (opts: PreviewNarrateInput): PreviewNarrateResult => {
  const { hat, connection } = opts
  const carded = opts.facet === "hat" ? undefined : opts
  const opening = opts.facet === "card" ? opts : undefined
  const story = opts.facet === "story" ? opts : undefined
  const assumed: Assumed = carded ?? {}
  const rows: Rows = carded?.rows ?? {}
  const A = assemble(preparedOf(carded?.card ?? NO_CARD), rows, carded?.cardId)
  const card = A.prepared.card
  const compiledState = A.prepared.state
  const cardId = carded?.cardId ?? card.id
  const packNames = carded?.packNames ?? A.packNames
  const RT = A.trace
  const R = A.resolved
  const by = labels(compiledState)
  const L = A.lore
  const budgetOf =
    opts.budget ?? ((nonHistory: number) => windowBudget({ contextTokens: connection.contextTokens }, {}, nonHistory))
  const derived = derivedFor(story?.memo ?? makeTurnMemoCore(), A, { budget: budgetOf, hat: () => hat })

  const diagnostics: PreviewDiagnostic[] = []
  const extraOmitted: OmittedItem[] = []
  for (const item of RT.omitted.filter((item) => item.reason === "invalid")) {
    diagnostics.push({
      level: "warn",
      code: "layer_dropped",
      message: `${item.source.from}: ${item.category} "${item.id}" skipped (${item.detail})`,
      source: item.source,
    })
  }

  // Determine path, opening state, and initial state
  const greetingsMeta = card.greetings.map((g, index) => ({
    index,
    label: shownGreeting(g).text.split("\n")[0]?.slice(0, 60) || `Opening ${index + 1}`,
    noteOnly: !!g.note?.trim(),
  }))
  const greetingIndex = !opening
    ? null
    : opening.greetingIndex === null
      ? null
      : card.greetings[opening.greetingIndex ?? 0]
        ? (opening.greetingIndex ?? 0)
        : null

  let basePath: readonly Turn[] = []
  let openingPatches: (typeof card.greetings)[number]["patches"] | undefined
  let openingEvents: readonly string[] = []
  let greetingNote: string | undefined
  if (story) {
    basePath = story.storyPath
  } else if (greetingIndex !== null) {
    const sgt = staticGreetingTurn(card, R.names, greetingIndex)
    if (sgt.turn) basePath = [sgt.turn]
    else {
      openingPatches = sgt.patches
      openingEvents = sgt.events ?? []
      greetingNote = sgt.note
    }
  }

  const rawInput = expandInput(opts.input ?? { text: "" }, R.names)
  const input: Input = greetingNote
    ? { ...rawInput, note: [greetingNote, rawInput.note?.trim() && rawInput.note].filter(Boolean).join("\n\n") }
    : rawInput

  const here = derived.at(basePath)
  const openedState: Schema.Json = openingPatches?.length ? applyPatch(here.state, openingPatches) : here.state
  const applyOverrides = (base: Schema.Json, overrides?: Record<string, Schema.Json>): Schema.Json => {
    if (!overrides) return base
    let cur = base
    for (const [path, value] of Object.entries(overrides)) {
      try {
        cur = applyPatch(cur, compiledState.setAtPointer(cur, path, value))
      } catch {
        // ignore invalid preview override
      }
    }
    return cur
  }
  const overriddenState: Schema.Json = applyOverrides(openedState, opening?.fields)
  const turnEvents = [...openingEvents, ...(opening?.events ?? [])]
  const gateEvents = [...turnEvents, ...here.post]
  const s1Context = here.context(overriddenState)

  // Story facet: a failed settlement is a fact on `story` (it does not hold the next turn back); what refuses the
  // next turn is a diagnostic
  const settlementFailed = !!story && basePath.some((t) => t.stages?.record?.status === "failed")

  if (story && basePath.at(-1)?.over)
    diagnostics.push({ level: "warn", code: "terminal_node", message: "Terminal node cannot accept children." })

  // One row for the turns before the last passage boundary: the request's history starts at the boundary
  const boundary = story ? boundaryIndex(basePath) : 0
  const earlier = basePath.slice(0, boundary)
  const firstEarlier = earlier[0]
  const lastEarlier = earlier.at(-1)
  if (firstEarlier && lastEarlier) {
    const label = firstEarlier === lastEarlier ? `#${firstEarlier.id}` : `#${firstEarlier.id}–#${lastEarlier.id}`
    extraOmitted.push({
      category: "turn",
      id: `turns-${firstEarlier.id}-${lastEarlier.id}`,
      label,
      reason: "earlier_passage",
      earlierPassage: { turns: earlier.length, boundary: basePath[boundary].id },
      source: { kind: "story", label },
    })
  }

  // Resources + residency + simulation (session.ts exact delivery semantics)
  const seenOnPath = basePath.flatMap((t) => t.deliveries)
  const resources: Resource[] = here.resources(overriddenState)
  const resident = story ? here.resident() : []

  // 1. What the player invoked, opened as a turn opens it (pre-turn.ts `openTurn`): an id the player cannot invoke here
  //    is named and left out, where the turn would be refused
  let invokedIds = [...new Set(input.invoke ?? [])]
  let opened = openTurn(resources, resident, { ...input, invoke: invokedIds })
  while ("invalid" in opened) {
    const invalid = opened.invalid
    diagnostics.push({
      level: "warn",
      code: "invalid_invoke",
      message: `${invalid}: cannot be invoked by player at this state`,
    })
    invokedIds = invokedIds.filter((id) => id !== invalid)
    opened = openTurn(resources, resident, { ...input, invoke: invokedIds })
  }
  let deliveries: DeliverySnapshot[] = opened.deliveries
  const preDisclosures: Disclosure[] = [...opened.looked]

  // 2. The lookup model's reads, assumed: what the turn may recall on its own (pre-turn.ts `recallable`, its lookup on;
  //    a preview recalls no note) read through contextLookup.read(), never bypassing access.model or parent-face rules
  const preInjected = latest([...resident, ...deliveries])
  const recall = recallable(
    {
      path: basePath,
      boundary: false,
      recall: true,
      input: { ...input, invoke: invokedIds },
      resources,
      notes: new Map(),
    },
    preInjected,
  )
  const lookupCtx = contextLookup(resources, preInjected, recall.entries)
  const catalogBefore = lookupCtx.catalog(input.text || input.note || "")
  const readableBefore = lookupCtx.readable().map((r) => r.resourceId)
  const assumedReads: string[] = []
  const rejectedReads: { resourceId: string; message: string }[] = []
  for (const resourceId of new Set(assumed.assumedReads ?? [])) {
    const result = lookupCtx.read([resourceId])
    if (result.ok) assumedReads.push(resourceId)
    else {
      rejectedReads.push({ resourceId, message: result.message })
      diagnostics.push({ level: "warn", code: "invalid_read", message: result.message })
    }
  }
  deliveries.push(...lookupCtx.delivered)
  preDisclosures.push(...lookupCtx.disclosures)

  // 3. Gate + disclosures + open windows
  const gate = here.gate({ state: overriddenState, events: turnEvents, before: preDisclosures })
  deliveries = withLoreOffers(deliveries, resident, L.entries, gate.offered)

  const activeMotifs =
    echoEnabled(RT.resolved.polish?.echo) && basePath.at(-1)?.motifs?.length ? basePath.at(-1)!.motifs : undefined
  const activeStorybook = projectedStorybook(
    card.storybook,
    here.activeKnots(overriddenState, gateEvents),
    s1Context,
    gateEvents,
    RT.resolved.names,
  )

  const compileWith = (history: readonly Msg[], omitted: readonly OmittedItem[]) =>
    compileNarrate({
      card,
      resolvedTrace: RT,
      hat,
      wire: {
        format: connection.format,
        prefill: connection.prefill,
        reasoningBack: connection.reasoningBack,
        cache: connection.cache,
        cadence: "session", // narrate runs inside a turn (pipeline/run.ts)
      },
      state: s1Context,
      history,
      told: latest([...resident, ...deliveries]),
      ...(activeStorybook.length && { storybook: activeStorybook }),
      stateText: compiledState.newsStateText(overriddenState),
      ...(activeMotifs && { motifs: activeMotifs }),
      input,
      events: gateEvents,
      packNames,
      extraOmitted: omitted,
    })
  // The window's last reading, as a turn's (capabilities/narrate.ts): over what the assembled request carries beside
  // its history, which only ever cuts more (derived.ts `window`)
  const drafted = compileWith(here.history(), extraOmitted)
  const final = here.window(nonHistoryTokens(inputComposition(drafted)))
  // One row for the turns before the window: it grows with the story, the rows a turn each would too
  const outside = story ? basePath.slice(boundary).slice(0, final.outside) : []
  const [first, last] = [outside[0], outside.at(-1)]
  const outsideRow: OmittedItem[] =
    first && last
      ? [
          {
            category: "turn",
            id: `turns-${first.id}-${last.id}`,
            label: first === last ? `#${first.id}` : `#${first.id}–#${last.id}`,
            reason: "outside_window",
            detail: `${outside.length} turns before the recent transcript's cut`,
            source: { kind: "story", label: first === last ? `#${first.id}` : `#${first.id}–#${last.id}` },
          },
        ]
      : []
  const prepped =
    outsideRow.length || final.entries.length !== here.window().entries.length
      ? compileWith(here.history(final.nonHistory), [...extraOmitted, ...outsideRow])
      : drafted

  const effectiveDeliver = hat?.deliver ?? connection.deliver ?? "text"
  const effectiveConnection: PreviewConnectionMeta = {
    ...connection,
    deliver: effectiveDeliver,
    ...(effectiveDeliver === "tool" && { toolChoice: hat?.toolChoice ?? "auto" }),
    ...(prepped.tool && { tool: prepped.tool }),
    ...(prepped.wrap && { wrap: true }),
    ...(prepped.cache && { cache: prepped.cache }),
  }

  if (effectiveDeliver === "tool" && connection.tools === false) {
    diagnostics.push({
      level: "error",
      code: "deliver_needs_tools",
      message: "hat deliver: tool requires native tool calling on this connection (capabilities.tools is false)",
      ...(hat && { source: { kind: "hat", hatId: hat.id, hatName: hat.name } }),
    })
  }
  if (connection.tools === false && prepped.messages.some((m) => m.role === "tool")) {
    const toolSrc =
      prepped.traces.find((tr) => tr.role === "tool")?.source ??
      (hat ? ({ kind: "hat", hatId: hat.id, hatName: hat.name } satisfies SourceRef) : undefined)
    diagnostics.push({
      level: "error",
      code: "hat_needs_tools",
      message: "hat tool handshake requires native tool calling on this connection (capabilities.tools is false)",
      ...(toolSrc && { source: traceSource(toolSrc) }),
    })
  }

  if (connection.format === "anthropic") {
    const i = prepped.messages.findIndex((m) => signedOnly(m) !== m)
    const src = i >= 0 ? (prepped.traces[i]?.spans[0]?.source ?? prepped.traces[i]?.source) : undefined
    if (i >= 0)
      diagnostics.push({
        level: "warn",
        code: "reasoning_unsigned",
        message:
          "anthropic takes reasoning back only with its own signature: written or unsigned reasoning is not sent",
        ...(src && { source: traceSource(src) }),
      })
  }

  const docs = [
    { messages: prepped.messages, traces: prepped.traces },
    ...(prepped.wrap ? [{ messages: prepped.wrap.messages, traces: prepped.wrap.traces }] : []),
  ]
  const assembledText = docs
    .flatMap(({ messages, traces }) => traces.map((tr) => ({ tr, msg: messages[tr.index] })))
    .filter(({ tr }) => tr.zone !== "history" && tr.zone !== "input")
    .flatMap(({ tr, msg }) => {
      const text = plainText(msg)
      if (!tr.spans.length) return [text]
      return tr.spans
        .filter((s) => s.source.label !== "direction" || s.source.kind !== "story")
        .map((s) => text.slice(s.start, s.end))
    })
    .join("\n")
  const messageHoles = unfilled([assembledText, greetingNote].join("\n"), R.names)
  if (messageHoles.length) {
    diagnostics.push({
      // with no card nothing was there to fill them: the holes are the template's, open as written
      level: carded ? "warn" : "info",
      code: "unfilled_holes",
      message: `Unfilled name holes: ${messageHoles.map((h) => `{{${h}}}`).join(", ")}`,
      holes: messageHoles,
    })
  }

  // Build Resource Lifecycle Panel with parallel independent states
  const postInjected = latest([...resident, ...deliveries])
  const lookupAfter = contextLookup(resources, postInjected, recall.entries)
  const unitsAfter = new Map(lookupAfter.units().map((u) => [u.resourceId, u]))
  const resourceMap = new Map(resources.map((r) => [r.resourceId, r]))
  const residentMap = new Map([...resident, ...resources.filter((r) => r.position)].map((d) => [d.resourceId, d]))
  const deliveredMap = new Map(deliveries.map((d) => [d.resourceId, d]))
  const seenIds = new Set(seenOnPath.map((s) => s.resourceId))
  const seenDisclosures: Disclosure[] = basePath.flatMap((t) => t.read)
  const windowOfferMap = new Map(gate.offered.map((d) => [d.id, d.layer]))

  const resourceViews: ResourceEntryView[] = []
  const sectionViews = (rid: ResourceId, list: readonly Resource[]): ResourceSectionView[] => {
    const u = unitsAfter.get(rid)
    return list.map((sec) => {
      const sDeliv = deliveredMap.get(sec.resourceId)
      const sRes = residentMap.get(sec.resourceId)
      return {
        resourceId: sec.resourceId,
        sectionId: sec.resourceId.slice(rid.length + 1),
        title: sec.title,
        text: sec.text,
        inCatalog: u?.sections?.some((x) => x.resourceId === sec.resourceId) ?? false,
        deliveredThisTurn: !!sDeliv,
        resident: !!sRes,
        ...(sDeliv?.superseded && { supersededRevision: sDeliv.superseded }),
      }
    })
  }
  const addResourceView = (spec: {
    resourceId: ResourceId
    origin: ResourceEntryView["origin"]
    title: string
    summary?: string
    text: string
    policy: Pick<ResourceEntryView, "access" | "activation" | "residency">
    playerSelectable: boolean
    source: SourceRef
    position?: unknown
    unlockedLayer?: number
    totalLayers?: number
    windowNextLayer?: number
    sections?: readonly ResourceSectionView[]
    unlockGates?: ResourceEntryView["unlockGates"]
    offerGate?: ResourceEntryView["offerGate"]
    layers?: ResourceEntryView["layers"]
  }) => {
    const { resourceId: rid, policy: pol, sections = [] } = spec
    const resSnap = residentMap.get(rid)
    const delivSnap = deliveredMap.get(rid)
    const u = unitsAfter.get(rid)
    const supersededRevision = delivSnap?.superseded ?? resSnap?.superseded
    const residencyStatus: ResidencyStatus = delivSnap
      ? "delivered_this_turn"
      : resSnap
        ? resSnap.residency === "permanent" || spec.position
          ? "resident_permanent"
          : "resident_in_window"
        : "none"
    resourceViews.push({
      resourceId: rid,
      origin: spec.origin,
      title: spec.title,
      ...(spec.summary && { summary: spec.summary }),
      text: spec.text,
      access: pol.access,
      activation: pol.activation,
      residency: pol.residency,
      unlockedLayer: spec.unlockedLayer ?? 1,
      totalLayers: spec.totalLayers ?? 1,
      residencyStatus,
      residentRevision: delivSnap?.revision ?? resSnap?.revision,
      ...(supersededRevision && { supersededRevision }),
      fellOutOfWindow: seenIds.has(rid) && !resSnap && !delivSnap,
      windowOpen: spec.windowNextLayer !== undefined,
      ...(spec.windowNextLayer !== undefined && { windowNextLayer: spec.windowNextLayer }),
      inCatalog: !!u && !u.resident,
      modelSelectable: !!u && !u.resident,
      playerSelectable: spec.playerSelectable,
      simulatedRead: assumedReads.includes(rid) || sections.some((s) => assumedReads.includes(s.resourceId)),
      playerInvoked: invokedIds.includes(rid),
      sections,
      unlockGates: spec.unlockGates ?? [],
      ...(spec.offerGate && { offerGate: spec.offerGate }),
      ...(spec.layers && { layers: spec.layers }),
      source: spec.source,
    })
  }

  // Card lore entries (including currently locked layer 0 ones!)
  for (const e of activeLore(card)) {
    const rid = entryResourceId("card", e.id)
    const loreEntry = L.entries.find((x) => x.id === e.id)!
    const depth = L.current(loreEntry, s1Context, seenDisclosures)
    const liveRes = resourceMap.get(rid)
    const face = liveRes ?? loreResource(loreEntry, depth)
    const sections =
      depth > 0
        ? sectionViews(rid, sectionResources(loreEntry, depth))
        : (loreEntry.sections ?? []).map((sec) => ({
            resourceId: entryResourceId("card", e.id, sec.id),
            sectionId: sec.id,
            title: sec.title?.trim() ?? "",
            text: sec.text,
            inCatalog: false,
            deliveredThisTurn: false,
            resident: false,
          }))
    const unlockGates = unlocks(e).map((c, idx) => ({
      path: unlockPath(e, idx),
      ...evaluateCondition(c, s1Context, by, gateEvents),
    }))
    const constantOffer = ("all" in e.offer && !e.offer.all.length) || ("any" in e.offer && !e.offer.any.length)
    addResourceView({
      resourceId: rid,
      origin: "card",
      title: face.title,
      summary: face.summary,
      text: depth > 0 ? loreEntry.layers.slice(0, depth).join("\n\n") : "",
      policy: policyDefaults("card", e),
      position: liveRes?.position,
      unlockedLayer: depth,
      totalLayers: e.layers.length,
      windowNextLayer: windowOfferMap.get(e.id),
      playerSelectable: !!liveRes?.access.player,
      sections,
      unlockGates,
      ...(!constantOffer && {
        offerGate: { path: `lore.${e.id}.offer`, ...evaluateCondition(e.offer, gate.context, by, gateEvents) },
      }),
      layers: e.layers.map((raw, idx) => ({ layer: idx + 1, text: expand(raw, R.names), unlocked: idx + 1 <= depth })),
      source: { kind: "card", cardId, entryId: e.id, resourceId: rid, path: `lore.${e.id}` },
    })
  }

  // Pack & local & harness entries
  for (const e of R.entries) {
    const rid = entryResourceId("pack", e.id)
    const liveRes = resourceMap.get(rid)
    const pol = policyDefaults("pack", e)
    const slash = e.id.indexOf("/")
    const entryName = slash >= 0 ? e.id.slice(slash + 1) : e.id
    addResourceView({
      resourceId: rid,
      origin: "pack",
      title: liveRes?.title ?? e.title?.trim() ?? "",
      summary: liveRes?.summary ?? (e.summary?.trim() || undefined),
      text: e.text,
      policy: pol,
      position: liveRes?.position,
      playerSelectable: pol.access.player,
      sections: sectionViews(rid, sectionResources({ ...e, source: "pack" }, 1)),
      source: RT.sources.entries[e.id] ?? {
        kind: "pack",
        from: e.from,
        packId: e.from,
        ...(packNames[e.from] && { packName: packNames[e.from] }),
        entryId: e.id,
        resourceId: rid,
        path: `entries.${entryName}`,
      },
    })
  }

  const cut: PreviewCut = {
    connection: effectiveConnection,
    messages: prepped.messages,
    ...((prepped.wiredMessages.length !== prepped.messages.length ||
      prepped.wiredMessages.some((m, i) => m !== prepped.messages[i])) && { wiredMessages: prepped.wiredMessages }),
    ...shownOnce(prepped.traces, prepped.messages, prepped.omitted),
    ...(prepped.wireError && { wireError: prepped.wireError }),
    ...(prepped.wrap && {
      wrap: { ...prepped.wrap, traces: shownOnce(prepped.wrap.traces, prepped.wrap.messages, []).traces },
    }),
    input: inputComposition(prepped),
    diagnostics,
  }
  if (!carded) return { ...cut, facet: "hat" }

  const part: PreviewCardPart = {
    card: { id: cardId, title: card.title ?? cardId },
    resources: resourceViews,
    upstream: {
      lookup: {
        status: !lookupReachable(L, R.entries, s1Context)
          ? "not_applicable"
          : assumedReads.length
            ? "simulated_assumed"
            : "skipped_in_preview",
        complete: catalogBefore.complete,
        catalogCount: catalogBefore.complete
          ? catalogBefore.units.length
          : Object.values(catalogBefore.counts).reduce((a, b) => a + b, 0),
        readableIds: readableBefore,
        assumedReads,
        rejectedReads,
      },
    },
    fields: compiledState.fieldsAt(overriddenState).map((f) => ({
      path: f.pointer,
      label: fieldLabel(f),
      type: f.kind,
      hidden: !!f.annotations.hidden,
      start: !!f.annotations.start,
      ...(f.min !== undefined && { min: f.min }),
      ...(f.max !== undefined && { max: f.max }),
      ...(f.enumValues !== undefined && { options: f.enumValues }),
      value: getAtPointer(overriddenState, f.pointer),
      initial: getAtPointer(openedState, f.pointer),
    })),
  }
  if (story)
    return {
      ...cut,
      ...part,
      facet: "story",
      story: {
        storyId: story.storyId,
        nodeId: story.nodeId ?? basePath.at(-1)?.id ?? null,
        branchHead: story.branchHead,
        turnCount: basePath.length,
        window: windowView(final, "request"),
        settlementFailed,
      },
    }
  return {
    ...cut,
    ...part,
    facet: "card",
    opening: {
      greetings: greetingsMeta,
      greetingIndex,
      eventOptions: eventOptions(card),
    },
  }
}

export { catalogBlock }
