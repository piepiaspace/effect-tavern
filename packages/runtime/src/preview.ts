import { activeLore } from "./card.ts"
// Shared `narrate` request preparation and design-time Prompt Tree preview (facets: hat, card, story).
// Both `session.ts` (real play) and `previewNarrate` assemble the narrate document through `prepareNarrate`,
// guaranteeing identical head (<standing_context>, <fiction>), hat, history, turn and tail output.
import { signedOnly, wire, type CacheTtl, type Message } from "@effect-tavern/provider/src/call.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { makeCard, shownGreeting, type Beat, type Card, type Field, type State } from "./card.ts"
import { holds, lookup, type Cond, type State as Paths } from "./cond.ts"
import {
  catalogBlock,
  contextLookup,
  turnDeliveries,
  fedResources,
  freeze,
  latest,
  loreResource,
  resourcesAt,
  policy as policyDefaults,
  sectionResources,
  uniqueDeliveries,
  type DeliverySnapshot,
  type Resource,
} from "./context.ts"
import { gateOf, makeDerived } from "./derived.ts"
import {
  evaluateHead,
  hatToolName,
  staged,
  type Hat,
  type HatEntry,
  type HatNarrateSlot,
  type HeadInput,
  type Msg,
  type Slotted,
} from "./fragment.ts"
import { boundaryIndex, narratorHistory, policyFor, type Policy } from "./history.ts"
import { type Input, type Turn as TurnOf } from "./journal.ts"
import { resolveWithTrace, type PackEntry, type ResolvedTrace, type Rows } from "./layer.ts"
import { makeLore, namedLore, type Disclosure, type Lore } from "./lore.ts"
import { expand, expandInput, fill, keepHoles, unfilled, type Names } from "./names.ts"
import { conditionChildren, unlockPath, unlocks } from "./paths.ts"
import { cond, labels } from "./phrase.ts"
import { feedsChronicle, type Product } from "./product.ts"
import { requestDetailed, type Ask, type Common, type HatSource } from "./request.ts"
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
  ttl?: CacheTtl
  contextTokens?: number
  foldThreshold?: number
  providerId?: string
  providerName?: string
  modelId?: string
  hatId?: string
  hatName?: string
  routingSource?: "stage" | "default" | "env" | "none"
}

export interface ResourceSectionView {
  resourceId: string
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
  resourceId: string
  origin: "card" | "pack" | "memory"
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
    | "passage_pending"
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

/** What the director and the lookup are assumed to have done: a preview runs neither. */
interface Assumed {
  assumedReads?: readonly string[]
  assumedMust?: readonly string[]
  assumedMay?: readonly string[]
  assumedTone?: string
}

/** One of three nesting facets, each adding materials to the one before: the hat alone, a card at an opening, a
 *  story's node. */
export type PreviewNarrateInput = {
  hat?: Hat
  connection: Omit<PreviewConnectionMeta, "toolChoice" | "tool" | "wrap">
  /** The fold policy the story's next turn runs under; absent, it is read off the connection's context window. */
  policy?: Policy
  input?: Input
} & (
  | { facet: "hat" }
  | ({
      facet: "card"
      card: Card
      cardId?: string
      rows: Rows
      packNames?: Readonly<Record<string, string>>
      greetingIndex?: number | null
      fields?: State
      events?: readonly string[]
    } & Assumed)
  | ({
      facet: "story"
      card: Card
      cardId?: string
      rows: Rows
      packNames?: Readonly<Record<string, string>>
      storyId: number
      nodeId: number | null
      storyPath: readonly TurnOf<Beat>[]
      branchHead: number | null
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
  diagnostics: readonly PreviewDiagnostic[]
}

export interface PreviewFieldView {
  path: string
  label: string
  type: Field["type"]
  hidden: boolean
  start: boolean
  min?: number
  max?: number
  options?: readonly string[]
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
    decide: {
      status: "skipped_in_preview" | "not_applicable"
      availableActions: readonly string[]
      events: readonly string[]
    }
    direct: {
      status: "skipped_in_preview" | "not_applicable"
      hasDirector: boolean
      open: readonly { id: string; text: string; layer: number }[]
      must: readonly string[]
      may: readonly string[]
      tone?: string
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
          storyId: number
          nodeId: number | null
          branchHead: number | null
          turnCount: number
          foldStart: number
          summarized: boolean
          summaryRange?: { from: number; to: number }
          settlementPending: boolean
        }
      })
  )

export interface PrepareNarrateInput {
  card: Card
  resolvedTrace: ResolvedTrace
  hat?: Hat
  wire: { format?: Format; prefill?: boolean; reasoningBack?: boolean; ttl?: CacheTtl }
  state: Paths
  history: readonly Msg[]
  summarized: boolean
  told: readonly DeliverySnapshot[]
  known?: string
  outcome: readonly string[]
  current?: string
  must: readonly (Disclosure & { text: string })[]
  may: readonly (Disclosure & { text: string })[]
  tone?: string
  input: Input
  correction?: string
  events?: readonly string[]
  packNames?: Readonly<Record<string, string>>
  extraOmitted?: readonly OmittedItem[]
}

export interface PrepareNarrateResult {
  messages: Message[]
  wiredMessages: Message[]
  traces: MessageTrace[]
  omitted: OmittedItem[]
  wireError?: WireErrorInfo
  /** request.ts `DetailedRequest`: the delivery tool under tool delivery, the wrapped context under wrap. */
  tool?: DeliveryToolTrace
  wrap?: WrapTrace & { messages: Message[] }
}

export const evaluateCondition = (
  c: Cond,
  state: Paths,
  by: (path: string) => string,
  events: readonly string[] = [],
): { expr: string; passed: boolean; details: ConditionDetail[] } => {
  const details: ConditionDetail[] = []
  const markSkipped = (path: string, node: Cond) => {
    const expr = cond(node, by)
    if ("path" in node) {
      details.push({ path: node.path, label: by(node.path), expr, passed: false, actual: undefined, skipped: true })
      return
    }
    if ("event" in node) {
      details.push({ path, label: node.event, expr, passed: false, actual: undefined, skipped: true })
      return
    }
    const children = conditionChildren(path, node)
    if (!children.length) {
      details.push({ path, label: expr, expr, passed: false, actual: undefined, skipped: true })
      return
    }
    for (const [childPath, child] of children) markSkipped(childPath, child)
  }
  const evalNode = (path: string, node: Cond): boolean => {
    const expr = cond(node, by)
    if ("path" in node) {
      const passed = holds(node, state, events)
      details.push({
        path: node.path,
        label: by(node.path),
        expr,
        passed,
        actual: lookup(state, node.path),
      })
      return passed
    }
    if ("event" in node) {
      const passed = events.includes(node.event)
      details.push({
        path,
        label: node.event,
        expr,
        passed,
        actual: passed,
      })
      return passed
    }
    if ("not" in node) {
      return !evalNode(`${path}.not`, node.not)
    }
    if ("all" in node) {
      if (!node.all.length) {
        details.push({ path, label: expr, expr, passed: true, actual: true })
        return true
      }
      let ok = true
      for (let i = 0; i < node.all.length; i++) {
        const childPath = `${path}.all[${i}]`
        if (!ok) {
          markSkipped(childPath, node.all[i])
          continue
        }
        if (!evalNode(childPath, node.all[i])) ok = false
      }
      return ok
    }
    // "any" in node
    if (!node.any.length) {
      details.push({ path, label: expr, expr, passed: false, actual: false })
      return false
    }
    let ok = false
    for (let i = 0; i < node.any.length; i++) {
      const childPath = `${path}.any[${i}]`
      if (ok) {
        markSkipped(childPath, node.any[i])
        continue
      }
      if (evalNode(childPath, node.any[i])) ok = true
    }
    return ok
  }
  const passed = evalNode("when", c)
  return { expr: cond(c, by), passed, details }
}

const traceSource = (source: SourceRef): SourceRef => {
  if (source.rawText === undefined) return source
  const compact = { ...source }
  delete compact.rawText
  return compact
}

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

/** Strip raw template text from traces before persisting to call logs (bodies live in `msgs`). */
export const stripTraceRawText = (traces: readonly MessageTrace[]): MessageTrace[] => {
  return traces.map((tr) => ({
    ...tr,
    ...(tr.source && { source: traceSource(tr.source) }),
    spans: tr.spans.map((sp) => ({ ...sp, source: traceSource(sp.source) })),
  }))
}

const enrichSourceWhen = (
  src: SourceRef,
  when: Cond | undefined,
  passed: boolean,
  state: Paths,
  by: (path: string) => string,
  events: readonly string[],
): SourceRef => {
  if (!when) return src
  const ev = evaluateCondition(when, state, by, events)
  return {
    ...src,
    when,
    whenText: ev.expr,
    whenResult: passed,
    whenDetails: ev.details,
  }
}

/** A handshake's arguments with every hole in its JSON string values filled (never by substitution into the JSON
 *  text, so a name with a quote or a newline stays a string); text that is not JSON is filled as text.  */
const expandToolInput = (raw: string, names: Names): string => {
  const deep = (v: unknown): unknown =>
    typeof v === "string"
      ? expand(v, names)
      : Array.isArray(v)
        ? v.map(deep)
        : v !== null && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)]))
          : v
  try {
    return JSON.stringify(deep(JSON.parse(raw)))
  } catch {
    return expand(raw, names)
  }
}

export const prepareHat = (
  worn: Hat,
  table: Names,
): {
  hat: Hat
  sources: {
    lead: (HatSource | undefined)[]
    head: (HatSource | undefined)[]
    turn: (HatSource | undefined)[]
    tail: (HatSource | undefined)[]
  }
  omitted: OmittedItem[]
} => {
  const omitted: OmittedItem[] = []
  // under tool delivery `{{tool}}` is the tool's name in every text of the hat, over a Names key of that spelling;
  // under its wrap `{{context}}` stays in the tool's description for request.ts to place the story context
  const toolName = hatToolName(worn)
  const names = toolName ? { ...table, tool: toolName } : table
  const toolField = (field: "description" | "param") => {
    const raw = worn.tool?.[field]
    if (!toolName || raw === undefined || !raw.trim()) return undefined
    const scope = field === "description" ? keepHoles(names, ["context"]) : names
    return expand(raw, scope)
  }
  const description = toolField("description")
  const param = toolField("param")
  const tool = worn.tool && {
    ...(worn.tool.name !== undefined && { name: worn.tool.name }),
    ...(description !== undefined && { description }),
    ...(param !== undefined && { param }),
  }
  const prep = (rows: readonly HatEntry[] = [], stage: "narrate" | "review", slot: HatNarrateSlot) => {
    const kept: HatEntry[] = []
    const sources: (HatSource | undefined)[] = []
    rows.forEach((m, i) => {
      const hasReasoning = (m.role === "assistant" || m.role === "tool") && Boolean(m.reasoning?.trim())
      const rawPreview = [hasReasoning ? m.reasoning : "", m.role === "tool" ? m.toolInput : "", m.text]
        .filter(Boolean)
        .join("\n")
      // A tool handshake is two messages: the call (reasoning) and the result (text), each with its own raw template.
      const src: SourceRef = {
        kind: "hat",
        hatId: worn.id,
        hatName: worn.name,
        hatStage: stage,
        hatSlot: slot,
        hatIndex: i,
        rawText: m.role === "tool" ? m.text : rawPreview,
      }
      const isBlank =
        m.role === "tool"
          ? !m.toolName.trim()
          : !m.text.trim() && !(m.role === "assistant" && Boolean(m.reasoning?.trim()))
      if (isBlank) {
        if (stage === "narrate")
          omitted.push({
            category: "hat",
            id: `${stage}.${slot}[${i}]`,
            label: worn.name,
            reason: "empty_text",
            source: src,
          })
        return
      }
      const expandedText = expand(m.text, names)
      const expandedReasoning = hasReasoning ? expand(m.reasoning!, names) : undefined
      const expandedInput = m.role === "tool" && m.toolInput ? expandToolInput(m.toolInput, names) : undefined
      if (m.role === "tool") {
        kept.push({
          ...m,
          toolName: m.toolName.trim(),
          ...(expandedInput !== undefined && { toolInput: expandedInput }),
          text: expandedText,
          ...(hasReasoning ? { reasoning: expandedReasoning } : { reasoning: undefined }),
        })
      } else {
        kept.push({
          role: m.role,
          text: expandedText,
          ...(hasReasoning && expandedReasoning !== undefined && { reasoning: expandedReasoning }),
        })
      }
      sources.push(m.role === "tool" && hasReasoning ? { ...src, rawReasoning: m.reasoning } : src)
    })
    return { kept, sources }
  }
  const lead = prep(worn.narrate?.lead, "narrate", "lead")
  const head = prep(worn.narrate?.head, "narrate", "head")
  const turn = prep(worn.narrate?.turn, "narrate", "turn")
  const tail = prep(worn.narrate?.tail, "narrate", "tail")
  const review = prep(worn.review?.head, "review", "head")

  return {
    hat: {
      ...worn,
      ...(tool && { tool }),
      narrate: { lead: lead.kept, head: head.kept, turn: turn.kept, tail: tail.kept },
      review: { head: review.kept },
    },
    sources: { lead: lead.sources, head: head.sources, turn: turn.sources, tail: tail.sources },
    omitted,
  }
}

export const sourceForDelivery = (
  cardId: string,
  d: Pick<DeliverySnapshot, "resourceId" | "title" | "text" | "source">,
  packNames?: Readonly<Record<string, string>>,
  rawText?: string,
): SourceRef => {
  if (d.resourceId.startsWith("card:")) {
    const body = d.resourceId.slice("card:".length)
    const hash = body.indexOf("#")
    const entryId = hash >= 0 ? body.slice(0, hash) : body
    const sectionId = hash >= 0 ? body.slice(hash + 1) : undefined
    return {
      kind: "card",
      cardId,
      entryId,
      ...(sectionId && { sectionId }),
      resourceId: d.resourceId,
      label: d.title,
      path: sectionId ? `lore.${entryId}.sections` : `lore.${entryId}`,
      ...(rawText !== undefined && { rawText }),
    }
  }
  if (d.resourceId.startsWith("pack:")) {
    const rest = d.resourceId.slice("pack:".length)
    const hash = rest.indexOf("#")
    const entryId = hash >= 0 ? rest.slice(0, hash) : rest
    const sectionId = hash >= 0 ? rest.slice(hash + 1) : undefined
    const slash = entryId.indexOf("/")
    const from = slash >= 0 ? entryId.slice(0, slash) : entryId
    const entry = slash >= 0 ? entryId.slice(slash + 1) : entryId
    return {
      kind: "pack",
      from,
      packId: from,
      ...(packNames?.[from] && { packName: packNames[from] }),
      entryId,
      ...(sectionId && { sectionId }),
      resourceId: d.resourceId,
      label: d.title,
      path: sectionId ? `entries.${entry}.sections.${sectionId}` : `entries.${entry}`,
      ...(rawText !== undefined && { rawText }),
    }
  }
  const body = d.resourceId.startsWith("memory:") ? d.resourceId.slice("memory:".length) : d.resourceId
  const slash = body.indexOf("/")
  const product = slash >= 0 ? body.slice(0, slash) : body
  return {
    kind: "story",
    resourceId: d.resourceId,
    label: d.title,
    path: `products.${product}`,
  }
}

export const sourceForDisclosure = (cardId: string, d: Disclosure, rawText?: string): SourceRef => ({
  kind: "card",
  cardId,
  entryId: d.id,
  layer: d.layer,
  label: d.id,
  path: `lore.${d.id}.layers[${d.layer - 1}]`,
  ...(rawText !== undefined && { rawText }),
})

/** Shared narrate assembly used identically by live sessions and design-time preview. */
export const prepareNarrate = (o: PrepareNarrateInput): PrepareNarrateResult => {
  const { card, resolvedTrace: RT, hat, wire: w, state } = o
  const R = RT.resolved
  const cardId = card.id
  const by = labels(card.rules)

  const frameInputs: HeadInput[] = R.frame.map((f, i) => ({
    ...f,
    source: RT.sources.frame[i],
  }))
  const tailInputs: HeadInput[] = R.tail.map((f, i) => ({
    ...f,
    source: RT.sources.tail[i],
  }))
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
    if (d.source === "memory") return undefined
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
  const disclosure = (d: Disclosure & { text: string }) => {
    const raw = lore.get(d.id)?.layers[d.layer - 1]
    return { ...d, source: sourceForDisclosure(cardId, d, raw !== d.text ? raw : undefined) }
  }
  // A reword owns the bodies delivered on that turn, even if an editor has since moved them to the head or tail.
  const frozen = new Set(o.told.map((d) => d.resourceId))
  const useLive = (m: Slotted) => !m.source?.resourceId || !frozen.has(m.source.resourceId)
  const ask: Ask = {
    stage: "narrate",
    fiction: keptFiction,
    history: o.history,
    summarized: o.summarized,
    told: o.told.map((d) => ({
      title: d.title,
      text: d.text,
      sourceRef: sourceForDelivery(cardId, d, o.packNames, rawDelivery(d)),
    })),
    known: o.known,
    outcome: o.outcome,
    current: o.current,
    must: o.must.map(disclosure),
    may: o.may.map(disclosure),
    tone: o.tone,
    correction: o.correction,
  }
  const common: Common = {
    cardId,
    frame: keptFrame.filter(useLive),
    tail: keptTail.filter(useLive),
    input: o.input,
  }
  const detailed = requestDetailed(common, ask, {
    reasoningBack: w.reasoningBack,
    ttl: w.ttl,
    ...(prepHat && { hat: prepHat.hat, hatSources: prepHat.sources }),
  })

  let wiredMessages: Message[] = detailed.messages
  let wireError: WireErrorInfo | undefined
  const toolPrefill = hat?.deliver === "tool" && detailed.messages.at(-1)?.role === "assistant"
  const toolPrefillMessage =
    "request ends in an assistant message, and hat deliver: tool cannot end in an assistant prefill: end the hat's tail in a user or system message"
  const prefillError = (message: string): WireErrorInfo => {
    const messageIndex = Math.max(0, detailed.messages.length - 1)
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
    try {
      wiredMessages = wire(w.format, detailed.messages, toolPrefill ? false : w.prefill)
    } catch (err) {
      wiredMessages = wire(w.format, detailed.messages, true)
      wireError = prefillError(toolPrefill ? toolPrefillMessage : err instanceof Error ? err.message : String(err))
    }
    // wire() leaves out a message anthropic would get empty (signedOnly): it has no wired role, the rest keep their order
    let j = 0
    detailed.traces.forEach((tr, i) => {
      const m = detailed.messages[i]
      if (w.format === "anthropic" && m && !signedOnly(m)) return
      const wm = wiredMessages[j++]
      if (wm) tr.wiredRole = wm.role
    })
  }

  return {
    messages: detailed.messages,
    wiredMessages,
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

/** An action may emit different tokens on each roll. Evaluate each effect sequence as the rules engine would. */
const eventOptions = (card: Card, rpg: ReturnType<typeof makeCard>, state: State): string[] => {
  const events = new Set<string>()
  const collectEffects = (effects: Card["rules"]["actions"][number]["do"]) => {
    if (!effects?.some((e) => "event" in e)) return
    for (const token of rpg.apply(
      state,
      effects.filter((e) => !("world" in e)),
    ).events)
      events.add(token)
  }
  for (const action of card.rules.actions) {
    for (const effects of action.roll === undefined ? [action.do] : [action.hit, action.miss]) collectEffects(effects)
  }
  for (const readout of card.rules.readouts ?? []) for (const option of readout.options) collectEffects(option.do)
  const collect = (c: Cond) => {
    if ("event" in c) events.add(c.event)
    else for (const [, child] of conditionChildren("", c)) collect(child)
  }
  for (const entry of card.lore) if (entry.offer && entry.enabled !== false) collect(entry.offer)
  return [...events]
}

const staticGreetingTurn = (
  card: Card,
  names: Names,
  greetingIndex: number,
): { turn?: TurnOf<Beat>; opening?: (typeof card.greetings)[number]["do"]; note?: string } => {
  const g = card.greetings[greetingIndex]
  if (!g) return {}
  const note = g.note?.trim() ? expand(g.note, names) : ""
  if (g.text?.trim() && !note) {
    const text = expand(g.text, names)
    const turn: TurnOf<Beat> = {
      id: 0,
      parent: null,
      input: { text: "" },
      read: [],
      deliveries: [],
      opportunities: [],
      ...(g.do && { opening: g.do }),
      beats: [],
      answers: {},
      end: "end",
      brief: { must: [], may: [] },
      reply: [{ type: "text", text }],
      fired: [],
      violated: [],
      products: {},
      changes: [],
      settlementStatus: "committed",
      settlementVersion: 0,
    }
    return { turn }
  }
  return { opening: g.do, note: note || undefined }
}

/** Whether lookup could ever read anything here: the catalog's own materials (context.ts `resourcesAt`) with every
 *  lore layer taken as unlocked — active card lore and the layers' pack entries — leave something `contextLookup` can
 *  read, or an enabled product recalls rows into memory that no feed already holds. */
const lookupReachable = (
  L: Lore<Paths, readonly string[]>,
  packs: readonly PackEntry[],
  products: readonly Product[],
  state: Parameters<typeof resourcesAt>[0]["state"],
): boolean => {
  if (products.some((p) => p.on && p.recall !== undefined && !(p.feed && !feedsChronicle(p)))) return true
  const resources = resourcesAt({
    lore: L,
    state,
    seen: L.entries.map((e) => ({ id: e.id, layer: e.layers.length })),
    packs,
    products: [],
  })
  // A player-only face can enter the request by invocation, opening its sections to lookup.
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
  id: "",
  title: "",
  fiction: [],
  greetings: [],
  rules: { fields: [], actions: [] },
  lore: [],
  guard: [],
}

export const previewNarrate = (opts: PreviewNarrateInput): PreviewNarrateResult => {
  const { hat, connection } = opts
  // the hat facet assembles on NO_CARD with no rows; the card facet at an opening; the story facet at a story's node
  const carded = opts.facet === "hat" ? undefined : opts
  const opening = opts.facet === "card" ? opts : undefined
  const story = opts.facet === "story" ? opts : undefined
  const assumed: Assumed = carded ?? {}
  const card = carded?.card ?? NO_CARD
  const rows: Rows = carded?.rows ?? {}
  const cardId = carded?.cardId ?? card.id
  const packNames = carded?.packNames ?? (rows.pack ? { [rows.pack.id]: rows.pack.name } : {})
  const RT = resolveWithTrace(card, rows, { cardId })
  const R = RT.resolved
  const by = labels(card.rules)
  const rpg = makeCard(card.rules)
  const cardLore = activeLore(card).map((e) => ({ ...e, source: "card" as const, ...gateOf(e.id, e.offer) }))
  const L = makeLore<Paths, readonly string[]>(namedLore(cardLore, R.names))
  const policy = opts.policy ?? policyFor(connection.contextTokens, connection.foldThreshold)
  const derived = makeDerived({
    catalogs: card.catalogs ?? [],
    rpg,
    L: () => L,
    lore: activeLore(card),
    packs: () => R.entries,
    heading: card.heading,
    products: () => R.products,
    policy: () => policy,
  })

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

  let basePath: readonly TurnOf<Beat>[] = []
  let openingEffects: (typeof card.greetings)[number]["do"] | undefined
  let greetingNote: string | undefined
  if (story) {
    basePath = story.storyPath
  } else if (greetingIndex !== null) {
    const sgt = staticGreetingTurn(card, R.names, greetingIndex)
    if (sgt.turn) basePath = [sgt.turn]
    else {
      openingEffects = sgt.opening
      greetingNote = sgt.note
    }
  }

  const rawInput = expandInput(opts.input ?? { text: "" }, R.names)
  const input: Input = greetingNote
    ? { ...rawInput, note: [greetingNote, rawInput.note?.trim() && rawInput.note].filter(Boolean).join("\n\n") }
    : rawInput

  const here = derived.at(basePath)
  const { tx, o: opened } = here.open(openingEffects)
  const sanitizeFields = (base: State, overrides?: State): State => {
    if (!overrides) return base
    const next: State = { ...base }
    for (const f of card.rules.fields) {
      if (!Object.hasOwn(overrides, f.path)) continue
      const v = overrides[f.path]
      if (f.type === "int" || f.type === "number") {
        if (typeof v !== "number" || !Number.isFinite(v)) continue
        let n = f.type === "int" ? Math.trunc(v) : v
        if (f.min !== undefined && n < f.min) n = f.min
        if (f.max !== undefined && n > f.max) n = f.max
        next[f.path] = n
      } else if (f.type === "boolean") {
        if (typeof v === "boolean") next[f.path] = v
      } else if (f.type === "enum") {
        if (typeof v === "string" && (!f.options || f.options.includes(v))) next[f.path] = v
      } else if (typeof v === "string") {
        next[f.path] = v
      }
    }
    return next
  }
  const overriddenState: State = sanitizeFields(opened.s, opening?.fields)
  const actionEvents = opening?.events ?? []
  const turnEvents = [...opened.events, ...actionEvents]
  const gateEvents = [...turnEvents, ...here.post]
  const s1Context = here.context(overriddenState, tx.world)

  // Story facet: a pending settlement and a missing summary are facts on `story`; what refuses the next turn is a diagnostic
  const settlementPending =
    !!story && basePath.some((t) => t.settlementStatus === "pending" || t.settlementStatus === "failed")

  if (story && basePath.some((t) => t.passageStatus === "pending" || t.passageStatus === "failed"))
    diagnostics.push({
      level: "warn",
      code: "passage_pending",
      message: "Parent passage must be completed before continuing.",
    })
  if (story && basePath.at(-1)?.end === "over")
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

  const foldStart = story ? here.fold() : 0
  const sum = story ? here.summary() : undefined
  if (story && foldStart > 0) {
    const epochTurns = basePath.slice(boundary)
    // One row for the folded run: it grows with the story, the rows a turn each would too; a turn is read on the Timeline.
    const foldedTurns = epochTurns.slice(0, foldStart)
    const first = foldedTurns[0]
    const last = foldedTurns.at(-1)
    if (first && last) {
      const label = first === last ? `#${first.id}` : `#${first.id}–#${last.id}`
      extraOmitted.push({
        category: "turn",
        id: `turns-${first.id}-${last.id}`,
        label,
        reason: sum ? "folded" : "outside_window",
        detail: sum
          ? `${foldedTurns.length} turns folded into summary (${sum.from}–${sum.to})`
          : `${foldedTurns.length} turns slid out of history window without summary`,
        source: { kind: "story", label },
      })
    }
  }

  // Resources + residency + simulation (session.ts exact delivery semantics)
  const seenOnPath = basePath.flatMap((t) => t.deliveries)
  const resources: Resource[] = here.resources(overriddenState, tx.world)
  const resident = story ? here.resident() : []
  const currentRes = fedResources(resources, R.products).map((r) => freeze(r))

  // 1. Player invocations (check access.player cleanly without mutating story)
  const invokedIds = [...new Set(input.invoke ?? [])]
  const playerSelected: Resource[] = []
  for (const id of invokedIds) {
    const found = resources.find((r) => r.resourceId === id && r.access.player)
    if (found) playerSelected.push(found)
    else {
      diagnostics.push({
        level: "warn",
        code: "invalid_invoke",
        message: `${id}: cannot be invoked by player at this state`,
      })
    }
  }

  // 2. Always-on model deliveries
  const initial = turnDeliveries(resources, playerSelected)
  let deliveries: DeliverySnapshot[] = initial.map((r) =>
    freeze(
      r,
      resident.find((s) => s.resourceId === r.resourceId),
    ),
  )
  const preDisclosures: Disclosure[] = initial.flatMap((r) => r.disclosures)

  // 3. Simulated model lookup reads via contextLookup.read() (never bypassing access.model!)
  const preInjected = latest([...resident, ...currentRes, ...deliveries])
  const lookupCtx = contextLookup(resources, preInjected)
  const catalogBefore = lookupCtx.catalog(input.text || input.note || "")
  const readableBefore = lookupCtx.readable().map((r) => r.resourceId)
  // as session.ts: lookup runs only on a turn with input; with none, an assumed read is neither delivered nor rejected
  const hasInput = !!(input.text || input.note)
  const assumedReads: string[] = []
  const rejectedReads: { resourceId: string; message: string }[] = []
  for (const resourceId of new Set(hasInput ? assumed.assumedReads : [])) {
    const result = lookupCtx.read([resourceId])
    if (result.ok) assumedReads.push(resourceId)
    else {
      rejectedReads.push({ resourceId, message: result.message })
      diagnostics.push({ level: "warn", code: "invalid_read", message: result.message })
    }
  }
  deliveries.push(...lookupCtx.delivered)
  preDisclosures.push(...lookupCtx.disclosures)

  // 4. Gate + disclosures + open windows
  const gate = here.gate({ state: overriddenState, world: tx.world, events: turnEvents, before: preDisclosures })
  const open = gate.open.map((d) => ({ ...d, text: L.text(d) }))
  const mustIds = assumed.assumedMust !== undefined ? assumed.assumedMust : []
  const mayIds =
    assumed.assumedMay !== undefined ? assumed.assumedMay : open.map((d) => d.id).filter((id) => !mustIds.includes(id))

  const revealed = [...gate.disclosures, ...open.filter((d) => mustIds.includes(d.id) || mayIds.includes(d.id))]
  for (const id of new Set(revealed.map((d) => d.id))) {
    const e = L.entries.find((x) => x.id === id)
    if (!e) continue
    const depth = Math.max(...revealed.filter((d) => d.id === id).map((d) => d.layer))
    const r = loreResource(e, depth)
    if (deliveries.some((s) => s.resourceId === r.resourceId && s.revision === r.revision)) continue
    deliveries.push(
      freeze(
        r,
        [...resident, ...deliveries].findLast((s) => s.resourceId === r.resourceId),
      ),
    )
  }
  deliveries = uniqueDeliveries(deliveries)

  const fed = here.known(false, tx.world)
  const prepped = prepareNarrate({
    card,
    resolvedTrace: RT,
    hat,
    wire: {
      format: connection.format,
      prefill: connection.prefill,
      reasoningBack: connection.reasoningBack,
      ttl: connection.ttl,
    },
    state: s1Context,
    history: story ? here.history() : narratorHistory(basePath),
    summarized: sum !== undefined,
    told: latest([...resident, ...deliveries]),
    outcome: actionEvents,
    current: fed.current,
    must: open.filter((d) => mustIds.includes(d.id)),
    may: open.filter((d) => mayIds.includes(d.id)),
    tone: assumed.assumedTone,
    input,
    events: gateEvents,
    packNames,
    extraOmitted,
  })

  const effectiveDeliver = hat?.deliver ?? connection.deliver ?? "text"
  const effectiveConnection: PreviewConnectionMeta = {
    ...connection,
    deliver: effectiveDeliver,
    ...(effectiveDeliver === "tool" && { toolChoice: hat?.toolChoice ?? "auto" }),
    ...(prepped.tool && { tool: prepped.tool }),
    ...(prepped.wrap && { wrap: true }),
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
        .filter((s) => s.source.label !== "input.note" || s.source.kind !== "runtime")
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
  const postInjected = latest([...resident, ...currentRes, ...deliveries])
  const lookupAfter = contextLookup(resources, postInjected)
  const unitsAfter = new Map(lookupAfter.units().map((u) => [u.resourceId, u]))
  const resourceMap = new Map(resources.map((r) => [r.resourceId, r]))
  const residentMap = new Map([...resident, ...resources.filter((r) => r.position)].map((d) => [d.resourceId, d]))
  const deliveredMap = new Map(deliveries.map((d) => [d.resourceId, d]))
  const seenIds = new Set(seenOnPath.map((s) => s.resourceId))
  const seenDisclosures: Disclosure[] = basePath.flatMap((t) => [...t.read, ...t.fired])
  const windowOfferMap = new Map(open.map((d) => [d.id, d.layer]))

  const resourceViews: ResourceEntryView[] = []

  // Card lore entries (including currently locked layer 0 ones!)
  for (const e of activeLore(card)) {
    const rid = `card:${e.id}`
    const loreEntry = L.entries.find((x) => x.id === e.id)!
    const depth = L.current(loreEntry, s1Context, seenDisclosures)
    const liveRes = resourceMap.get(rid)
    const face = liveRes ?? loreResource(loreEntry, depth)
    const pol = policyDefaults("card", e)
    const resSnap = residentMap.get(rid)
    const delivSnap = deliveredMap.get(rid)
    const u = unitsAfter.get(rid)
    const openNext = windowOfferMap.get(e.id)

    const residencyStatus: ResidencyStatus = delivSnap
      ? "delivered_this_turn"
      : resSnap
        ? resSnap.residency === "permanent" || liveRes?.position
          ? "resident_permanent"
          : "resident_in_window"
        : "none"

    const sections: ResourceSectionView[] =
      depth > 0
        ? sectionResources(loreEntry, depth).map((sec) => {
            const secId = sec.resourceId.slice(rid.length + 1)
            const sDeliv = deliveredMap.get(sec.resourceId)
            const sRes = residentMap.get(sec.resourceId)
            const secUnit = u?.sections?.some((x) => x.resourceId === sec.resourceId) ?? false
            return {
              resourceId: sec.resourceId,
              sectionId: secId,
              title: sec.title,
              text: sec.text,
              inCatalog: secUnit,
              deliveredThisTurn: !!sDeliv,
              resident: !!sRes,
              ...(sDeliv?.superseded && { supersededRevision: sDeliv.superseded }),
            }
          })
        : (loreEntry.sections ?? []).map((sec) => ({
            resourceId: `${rid}#${sec.id}`,
            sectionId: sec.id,
            title: sec.title?.trim() ?? "",
            text: sec.text,
            inCatalog: false,
            deliveredThisTurn: false,
            resident: false,
          }))

    const unlockGates = unlocks(e).map((c, idx) => {
      const ev = evaluateCondition(c, s1Context, by, gateEvents)
      return { path: unlockPath(e, idx), expr: ev.expr, passed: ev.passed, details: ev.details }
    })
    const offerEv = evaluateCondition(e.offer, gate.context, by, gateEvents)
    const constantOffer = ("all" in e.offer && !e.offer.all.length) || ("any" in e.offer && !e.offer.any.length)

    resourceViews.push({
      resourceId: rid,
      origin: "card",
      title: face.title,
      ...(face.summary && { summary: face.summary }),
      text: depth > 0 ? loreEntry.layers.slice(0, depth).join("\n\n") : "",
      access: pol.access,
      activation: pol.activation,
      residency: pol.residency,
      unlockedLayer: depth,
      totalLayers: e.layers.length,
      residencyStatus,
      residentRevision: delivSnap?.revision ?? resSnap?.revision,
      supersededRevision: delivSnap?.superseded ?? resSnap?.superseded,
      fellOutOfWindow: seenIds.has(rid) && !resSnap && !delivSnap,
      windowOpen: openNext !== undefined,
      ...(openNext !== undefined && { windowNextLayer: openNext }),
      inCatalog: !!u && !u.resident,
      modelSelectable: !!u && !u.resident,
      playerSelectable: !!liveRes?.access.player,
      simulatedRead: assumedReads.includes(rid) || sections.some((s) => assumedReads.includes(s.resourceId)),
      playerInvoked: invokedIds.includes(rid),
      sections,
      unlockGates,
      ...(!constantOffer && { offerGate: { path: `lore.${e.id}.offer`, ...offerEv } }),
      layers: e.layers.map((raw, idx) => ({
        layer: idx + 1,
        text: expand(raw, R.names),
        unlocked: idx + 1 <= depth,
      })),
      source: { kind: "card", cardId, entryId: e.id, resourceId: rid, path: `lore.${e.id}` },
    })
  }

  // Pack & local & harness entries
  for (const e of R.entries) {
    const rid = `pack:${e.id}`
    const liveRes = resourceMap.get(rid)
    const pol = policyDefaults("pack", e)
    const resSnap = residentMap.get(rid)
    const delivSnap = deliveredMap.get(rid)
    const u = unitsAfter.get(rid)
    const residencyStatus: ResidencyStatus = delivSnap
      ? "delivered_this_turn"
      : resSnap
        ? resSnap.residency === "permanent" || liveRes?.position
          ? "resident_permanent"
          : "resident_in_window"
        : "none"
    const slash = e.id.indexOf("/")
    const entryName = slash >= 0 ? e.id.slice(slash + 1) : e.id
    const title = liveRes?.title ?? e.title?.trim() ?? ""
    const summary = liveRes?.summary ?? (e.summary?.trim() || undefined)
    const sections: ResourceSectionView[] = sectionResources({ ...e, source: "pack" }, 1).map((sec) => {
      const secId = sec.resourceId.slice(rid.length + 1)
      const sDeliv = deliveredMap.get(sec.resourceId)
      const sRes = residentMap.get(sec.resourceId)
      const secUnit = u?.sections?.some((x) => x.resourceId === sec.resourceId) ?? false
      return {
        resourceId: sec.resourceId,
        sectionId: secId,
        title: sec.title,
        text: sec.text,
        inCatalog: secUnit,
        deliveredThisTurn: !!sDeliv,
        resident: !!sRes,
        ...(sDeliv?.superseded && { supersededRevision: sDeliv.superseded }),
      }
    })
    resourceViews.push({
      resourceId: rid,
      origin: "pack",
      title,
      ...(summary && { summary }),
      text: e.text,
      access: pol.access,
      activation: pol.activation,
      residency: pol.residency,
      unlockedLayer: 1,
      totalLayers: 1,
      residencyStatus,
      residentRevision: delivSnap?.revision ?? resSnap?.revision,
      ...(delivSnap?.superseded || resSnap?.superseded
        ? { supersededRevision: delivSnap?.superseded ?? resSnap?.superseded }
        : {}),
      fellOutOfWindow: seenIds.has(rid) && !resSnap && !delivSnap,
      windowOpen: false,
      inCatalog: !!u && !u.resident,
      modelSelectable: !!u && !u.resident,
      playerSelectable: pol.access.player,
      simulatedRead: assumedReads.includes(rid) || sections.some((s) => assumedReads.includes(s.resourceId)),
      playerInvoked: invokedIds.includes(rid),
      sections,
      unlockGates: [],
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

  // Memory resources (table / list recalled rows)
  for (const r of resources.filter((x) => x.source === "memory")) {
    const resSnap = residentMap.get(r.resourceId)
    const delivSnap = deliveredMap.get(r.resourceId)
    const u = unitsAfter.get(r.resourceId)
    const residencyStatus: ResidencyStatus = delivSnap
      ? "delivered_this_turn"
      : resSnap
        ? resSnap.residency === "permanent"
          ? "resident_permanent"
          : "resident_in_window"
        : "none"
    resourceViews.push({
      resourceId: r.resourceId,
      origin: "memory",
      title: r.title,
      text: r.text,
      access: r.access,
      activation: r.activation,
      residency: r.residency,
      unlockedLayer: 1,
      totalLayers: 1,
      residencyStatus,
      residentRevision: delivSnap?.revision ?? resSnap?.revision,
      fellOutOfWindow: seenIds.has(r.resourceId) && !resSnap && !delivSnap,
      windowOpen: false,
      inCatalog: !!u && !u.resident,
      modelSelectable: !!u && !u.resident,
      playerSelectable: r.access.player,
      simulatedRead: assumedReads.includes(r.resourceId),
      playerInvoked: invokedIds.includes(r.resourceId),
      sections: [],
      unlockGates: [],
      source: { kind: "story", resourceId: r.resourceId, path: r.product ? `products.${r.product}` : undefined },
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
    diagnostics,
  }
  if (!carded) return { ...cut, facet: "hat" }

  const part: PreviewCardPart = {
    card: { id: cardId, title: card.title ?? cardId },
    resources: resourceViews,
    upstream: {
      lookup: {
        status: !lookupReachable(L, R.entries, R.products, s1Context)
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
      decide: {
        status: card.rules.actions.length ? "skipped_in_preview" : "not_applicable",
        availableActions: rpg.available(overriddenState, s1Context).map((a) => a.id),
        events: actionEvents,
      },
      direct: {
        status: card.director && open.length ? "skipped_in_preview" : "not_applicable",
        hasDirector: !!card.director,
        open: open.map((d) => ({ id: d.id, text: d.text, layer: d.layer })),
        must: mustIds,
        may: mayIds,
        ...(assumed.assumedTone && { tone: assumed.assumedTone }),
      },
    },
    fields: card.rules.fields.map((f) => ({
      path: f.path,
      label: f.label ?? f.path,
      type: f.type,
      hidden: !!f.hidden,
      start: !!f.start,
      ...(f.min !== undefined && { min: f.min }),
      ...(f.max !== undefined && { max: f.max }),
      ...(f.options !== undefined && { options: f.options }),
      value: lookup({ fields: overriddenState }, f.path),
      initial: lookup({ fields: opened.s }, f.path),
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
        foldStart,
        summarized: sum !== undefined,
        ...(sum && { summaryRange: { from: sum.from, to: sum.to } }),
        settlementPending,
      },
    }
  return {
    ...cut,
    ...part,
    facet: "card",
    opening: {
      greetings: greetingsMeta,
      greetingIndex,
      eventOptions: eventOptions(card, rpg, overriddenState),
    },
  }
}

export { catalogBlock }
