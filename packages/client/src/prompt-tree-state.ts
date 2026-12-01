import type { CardId, NodeId, StoryId, ResourceId } from "@effect-tavern/runtime/src/ids.ts"
// Pure state, per-tab return memory, and source navigation helpers for Prompt Tree.
import type { State } from "@effect-tavern/runtime/src/card.ts"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import type {
  DeliveryToolTrace,
  MessageTrace,
  OmittedItem,
  SourceRef,
  Span,
  WrapTrace,
} from "@effect-tavern/runtime/src/trace.ts"
import type { PreviewDiagnostic, PreviewFieldView, PreviewNarrateResult } from "@effect-tavern/runtime/src/preview.ts"
import { onCardPage, type PreviewRequest } from "./wire.ts"
import { textOf } from "./inspect.ts"
import { activeOf, isFreeChat, registry, stories, tabs, type Tab } from "./store.ts"
import { open, trade } from "./pages.ts"
import type { PackTarget } from "./settings-navigation.ts"
import { t } from "./i18n.ts"

/** Who the cut is made for, and so what it is made on: the Hat editor (the template alone, a card only when the author
 *  applies one as a sample), the Workshop (a card at an opening), or play (a story's node, for the player's eyes). */
export type PromptTreeOwner = "hat" | "card" | "play"

export interface PromptTreeMemory {
  owner: PromptTreeOwner
  /** Null: the template alone, no card's materials. */
  cardId: CardId | null
  /** With a card: at an opening (`sandbox`) or at a story's node (`story`, once `storyId` names one). */
  mode: "sandbox" | "story"
  greetingIndex?: number | null
  fields: Record<string, unknown>
  events: string[]
  inputText: string
  inputNote: string
  inputInvoke: ResourceId[]
  assumedReads: string[]
  storyId?: StoryId
  /** Absent: the story's head. Null: before its first turn. */
  nodeId?: NodeId | null
  hatId?: string
  selectedKey: string | null
  expandedMessages: number[]
  showOmitted: boolean
  showResources: boolean
}

export const defaultMemory = (owner: PromptTreeOwner, cardId: CardId | null): PromptTreeMemory => ({
  owner,
  cardId,
  mode: "sandbox",
  fields: {},
  events: [],
  inputText: "",
  inputNote: "",
  inputInvoke: [],
  assumedReads: [],
  selectedKey: null,
  expandedMessages: [],
  showOmitted: false,
  showResources: false,
})

// Each preview on a tab's Back stack keeps its own trial. An editor reads the nearest preview below it.
const memories = new Map<number, PromptTreeMemory[]>()
const isPreview = (page: Tab["under"][number] | undefined) =>
  page === "prompt-tree" || (typeof page === "object" && "page" in page && page.page === "prompt-tree")
const coveredPreviews = (tab: Tab) => tab.under.filter(isPreview).length
const memoryIndex = (id: number) => {
  const tab = registry.get(tabs).list.find((t) => t.id === id)
  if (!tab) return 0
  return Math.max(0, coveredPreviews(tab) - (tab.page === "prompt-tree" ? 0 : 1))
}

export const getPromptTreeMemory = (tabId: number): PromptTreeMemory | undefined =>
  memories.get(tabId)?.[memoryIndex(tabId)]

export const setPromptTreeMemory = (tabId: number, mem: PromptTreeMemory, index = memoryIndex(tabId)): void => {
  const stack = memories.get(tabId) ?? []
  stack[index] = mem
  stack.length = index + 1
  memories.set(tabId, stack)
}

export const patchPromptTreeMemory = (tabId: number, patch: Partial<PromptTreeMemory>): PromptTreeMemory => {
  const cur = getPromptTreeMemory(tabId) ?? defaultMemory("hat", null)
  const next: PromptTreeMemory = { ...cur, ...patch }
  setPromptTreeMemory(tabId, next)
  return next
}

export const clearPromptTreeMemory = (tabId: number): void => {
  memories.delete(tabId)
}

export type OpenPromptTreeOptions =
  | { owner: "hat"; hatId: string }
  | { owner: "card"; cardId: CardId }
  /** No `storyId`: the card at its default opening. No `nodeId`: the story's head. */
  | { owner: "play"; cardId: CardId; storyId?: StoryId; nodeId?: NodeId | null }

/** Whether a tab's memory was left by the same owner on the same subject: only then does an open resume it. */
const sameContext = (mem: PromptTreeMemory, opts: OpenPromptTreeOptions): boolean => {
  if (mem.owner !== opts.owner) return false
  switch (opts.owner) {
    case "hat":
      return mem.hatId === opts.hatId
    case "card":
      return mem.cardId === opts.cardId
    case "play":
      return mem.cardId === opts.cardId && mem.storyId === opts.storyId
  }
}

/** Whether a tab's memory cuts what this open names, whoever opened it: the same template, card or story. */
const sameSubject = (mem: PromptTreeMemory, opts: OpenPromptTreeOptions): boolean => {
  switch (opts.owner) {
    case "hat":
      return mem.hatId === opts.hatId
    case "card":
      return mem.cardId === opts.cardId
    case "play":
      return sameContext(mem, opts)
  }
}

/** Opens the Prompt Tree page on the active tab for the owner that names it. The tab's memory carries over only within
 *  the same owner's context; any other open starts clean. Over a Prompt Tree on the same subject (an editor a source
 *  link jumped to from it) the open goes back to that page as it was left, not a second one over it. */
export const openPromptTree = (opts: OpenPromptTreeOptions): void => {
  const tab = activeOf(registry.get(tabs))
  const existing = getPromptTreeMemory(tab.id)
  const resumed = existing && sameContext(existing, opts) ? existing : undefined
  const under = tab.under.at(-1)
  const covered = isPreview(under)
  let next: PromptTreeMemory
  switch (opts.owner) {
    case "hat":
      next = resumed ?? { ...defaultMemory("hat", null), hatId: opts.hatId }
      break
    case "card":
      next = resumed ?? defaultMemory("card", opts.cardId)
      break
    case "play":
      next = {
        ...(resumed ?? defaultMemory("play", opts.cardId)),
        mode: opts.storyId === undefined ? "sandbox" : "story",
        storyId: opts.storyId,
        nodeId: opts.nodeId,
      }
      break
  }
  if (covered && existing && sameSubject(existing, opts)) {
    setPromptTreeMemory(tab.id, resumed ? next : existing)
    return trade()
  }
  setPromptTreeMemory(tab.id, next, coveredPreviews(tab))
  open("prompt-tree")
}

/** From Writing preview the open story's head, or the card at its default opening. Node tools name their branch. */
export const previewFromPlay = (target: { cardId: CardId } | { nodeId: NodeId }): void => {
  const tab = activeOf(registry.get(tabs))
  const story = registry.get(stories)?.stories.find((s) => s.id === tab.story)
  if ("nodeId" in target) {
    if (story) openPromptTree({ owner: "play", cardId: story.card, storyId: story.id, nodeId: target.nodeId })
    return
  }
  const own = story?.card === target.cardId && !onCardPage(tab) ? story : undefined
  openPromptTree({ owner: "play", cardId: target.cardId, storyId: own?.id })
}

/** Pure builder for POST /api/preview payload from PromptTreeMemory: no card is the hat facet, a story picked is the
 *  story facet, else the card facet. */
export const buildPreviewRequest = (mem: PromptTreeMemory): PreviewRequest => {
  const hasInput = mem.inputText.length > 0 || mem.inputNote.length > 0 || mem.inputInvoke.length > 0
  const input = hasInput
    ? {
        text: mem.inputText,
        ...(mem.inputNote ? { note: mem.inputNote } : {}),
        ...(mem.inputInvoke.length ? { invoke: mem.inputInvoke } : {}),
      }
    : undefined
  const common = { ...(mem.hatId !== undefined && { hatId: mem.hatId }), ...(input && { input }) }
  if (mem.cardId === null) return { facet: "hat", ...common }

  const assumed = mem.assumedReads.length ? { assumedReads: mem.assumedReads } : {}
  if (mem.mode === "story" && mem.storyId !== undefined) {
    return {
      facet: "story",
      storyId: mem.storyId,
      ...(mem.nodeId !== undefined && { nodeId: mem.nodeId }),
      ...common,
      ...assumed,
    }
  }

  const fields: State = {}
  for (const [k, v] of Object.entries(mem.fields)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") fields[k] = v
  }
  return {
    facet: "card",
    cardId: mem.cardId,
    ...(mem.greetingIndex !== undefined && { greetingIndex: mem.greetingIndex }),
    ...(Object.keys(fields).length && { fields }),
    ...(mem.events.length && { events: mem.events }),
    ...common,
    ...assumed,
  }
}

/** A move of the cut to another sample card, mode or story, or back before the story's first turn, drops the trial picks
 *  named against where it was: a resource read or invoked there may be gone, or locked again. Any other patch passes. */
export const moveCut = (mem: PromptTreeMemory, patch: Partial<PromptTreeMemory>): Partial<PromptTreeMemory> => {
  const moved =
    ("cardId" in patch && patch.cardId !== mem.cardId) ||
    ("mode" in patch && patch.mode !== mem.mode) ||
    ("storyId" in patch && patch.storyId !== mem.storyId) ||
    (patch.nodeId === null && mem.nodeId !== null)
  return moved ? { ...patch, assumedReads: [], inputInvoke: [] } : patch
}

/** The fields the page set off their opening value: what Reset takes back. */
export const modifiedFields = (
  fields: PromptTreeMemory["fields"],
  views: readonly Pick<PreviewFieldView, "path" | "initial">[],
): number => views.filter((f) => Object.hasOwn(fields, f.path) && fields[f.path] !== f.initial).length

/** Whether lookup runs on a real turn: any turn with input (text, note, or player invoke), or a note-only opening. */
export const lookupRuns = (
  mem: Pick<PromptTreeMemory, "inputText" | "inputNote"> & { inputInvoke?: readonly string[] },
  r: PreviewNarrateResult | null,
) =>
  !!(mem.inputText || mem.inputNote || mem.inputInvoke?.length) ||
  (r?.facet === "card" && !!r.opening.greetings.find((g) => g.index === r.opening.greetingIndex)?.noteOnly)

export type SourceTarget =
  | { kind: "workshop"; cardId: CardId; tab: "card" | "prompts" }
  | { kind: "pack"; packId: string; location: PackTarget }
  | { kind: "hat"; hatId?: string }
  | { kind: "persona"; personaId?: string }
  | { kind: "inspect"; nodeId: NodeId }
  | { kind: "timeline" }

export interface SourceDestination {
  ok: boolean
  target?: SourceTarget
  reason?: "builtIn" | "runtime" | "story"
}

/** Deleting a saved Hat also releases its explicit preview selection on any open tab. */
export const forgetPreviewHat = (id: string): void => {
  for (const stack of memories.values())
    stack.forEach((mem, i) => {
      if (mem.hatId === id) stack[i] = { ...mem, hatId: undefined }
    })
}

/** Only the first dot separates the field. Entry, section and product IDs can themselves contain dots. */
const packTarget = ({ path = "", sectionId }: SourceRef): PackTarget => {
  const dot = path.indexOf(".")
  const field = dot < 0 ? "" : path.slice(0, dot)
  const id = path.slice(dot + 1)
  switch (field) {
    case "entries": {
      const suffix = sectionId && `.sections.${sectionId}`
      return { tab: "prompts", itemId: suffix && id.endsWith(suffix) ? id.slice(0, -suffix.length) : id }
    }
    case "products":
      return { tab: "products", itemId: id }
    case "lexicon":
      return { tab: "lexicon", itemId: id }
    default:
      return { tab: "prompts" }
  }
}

/** Resolves where clicking a SourceRef's edit link should navigate, or why jumping is disabled. */
export const sourceDestination = (
  source: SourceRef,
  ctx: {
    cardId?: CardId | null
    hasPack?: (packId: string) => boolean
    hasNode?: (nodeId: NodeId) => boolean
    hasStory?: boolean
    isFreeChatCard?: boolean
  } = {},
): SourceDestination => {
  if (source.builtIn || source.kind === "harness") {
    return { ok: false, reason: "builtIn" }
  }
  if (source.kind === "runtime") {
    return { ok: false, reason: "runtime" }
  }
  switch (source.kind) {
    case "card": {
      const cid = source.cardId ?? ctx.cardId ?? undefined
      const path = source.path ?? ""
      if (!cid || ctx.isFreeChatCard || isFreeChat(cid)) return { ok: false, reason: "builtIn" }
      const tab = /^(lore|fiction)\./.test(path) ? "prompts" : "card"
      return { ok: true, target: { kind: "workshop", cardId: cid, tab } }
    }
    case "pack": {
      const id = source.packId ?? source.from
      if (!id || (ctx.hasPack && !ctx.hasPack(id))) return { ok: false }
      return { ok: true, target: { kind: "pack", packId: id, location: packTarget(source) } }
    }
    case "hat":
      return { ok: true, target: { kind: "hat", hatId: source.hatId } }
    case "persona":
      return { ok: true, target: { kind: "persona", personaId: source.personaId } }
    case "local":
      return { ok: false, reason: "runtime" }
    case "story": {
      if (source.nodeId !== undefined && ctx.hasNode?.(source.nodeId)) {
        return { ok: true, target: { kind: "inspect", nodeId: source.nodeId } }
      }
      if (ctx.hasStory) {
        return { ok: true, target: { kind: "timeline" } }
      }
      return { ok: false, reason: "story" }
    }
  }
}

/** Extracts plain text from a provider Message (string or structured parts array). */
export const messageText = (m: Message | undefined): string => (m ? textOf(m) : "")

/** Safely slices a UTF-16 half-open span `[start, end)` from message text. */
export const sliceSpanText = (text: string, span: Pick<Span, "start" | "end">): string => {
  const start = Math.max(0, Math.min(text.length, span.start))
  const end = Math.max(start, Math.min(text.length, span.end))
  return text.slice(start, end)
}

/** Produces a clean single-line snippet for compact outline rows. */
export const snippetOf = (text: string, max = 96): string => {
  let line = ""
  let space = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (/\s/.test(char)) {
      space = line.length > 0
      continue
    }
    if (space) line += " "
    space = false
    line += char
    if (line.length > max) return `${line.slice(0, max - 1)}…`
  }
  return line
}

/** Identify a source across evaluations even when its offsets, text or condition results change. */
const sourceKey = (s: SourceRef) => [
  s.kind,
  s.from,
  s.cardId,
  s.packId,
  s.personaId,
  s.hatId,
  s.hatStage,
  s.hatSlot,
  s.hatIndex,
  s.nodeId,
  s.fragmentId,
  s.entryId,
  s.resourceId,
  s.layer,
  s.sectionId,
  s.path,
  s.label,
]

const sourceRows = <T>(items: readonly T[], identity: (item: T) => unknown[]) => {
  const counts = new Map<string, number>()
  return items.map((item) => {
    const source = JSON.stringify(identity(item))
    const ordinal = counts.get(source) ?? 0
    counts.set(source, ordinal + 1)
    return { key: `${source}:${ordinal}`, item }
  })
}
export const spanRows = (spans: readonly Span[]) => sourceRows(spans, (s) => [s.kind, ...sourceKey(s.source)])
export const omittedRows = (items: readonly OmittedItem[]) =>
  sourceRows(items, (o) => [o.category, o.id, ...sourceKey(o.source)])

/** Share unchanged branches of the JSON outline, including individual spans within a changed message. */
function shareJson<T>(prev: unknown, next: T): T {
  if (prev === next || !prev || !next || typeof prev !== "object" || typeof next !== "object") return next
  if (Array.isArray(prev) !== Array.isArray(next)) return next
  const old = prev as Record<string, unknown>
  const fresh = next as Record<string, unknown>
  const keys = Object.keys(fresh)
  let equal = keys.length === Object.keys(old).length
  let copy: Record<string, unknown> | undefined
  for (const key of keys) {
    const value = shareJson(old[key], fresh[key])
    if (!Object.hasOwn(old, key) || value !== old[key]) equal = false
    if (value !== fresh[key]) {
      copy ??= (Array.isArray(next) ? next.slice() : { ...fresh }) as Record<string, unknown>
      copy[key] = value
    }
  }
  if (equal) return prev as T
  return (copy as T | undefined) ?? next
}

/** The wrapped messages as the tool's description carries them (#220): each section's body, with its trace. A message
 *  with no section (its reasoning alone, which the description's text cannot carry) is not among them. */
export const wrappedTexts = (
  description: string,
  wrap: Pick<WrapTrace, "traces" | "sections">,
): { trace: MessageTrace; text: string }[] =>
  wrap.sections.flatMap((s) => {
    const trace = wrap.traces[s.trace]
    return trace ? [{ trace, text: description.slice(s.body.start, s.body.end) }] : []
  })

/** The delivery tool as drawn: its fields, and under the wrap its description cut where the context sits (`before` and
 *  `after` are the description's own wording around it). */
export const toolParts = (
  tool: Pick<DeliveryToolTrace, "name" | "description" | "param">,
  wrap?: Pick<WrapTrace, "context">,
) => {
  const at = wrap ? wrap.context : { start: tool.description.length, end: tool.description.length }
  return {
    name: tool.name,
    param: tool.param,
    description: tool.description,
    before: tool.description.slice(0, at.start),
    context: tool.description.slice(at.start, at.end),
    after: tool.description.slice(at.end),
  }
}

/** A preview diagnostic in words, read where it is drawn; one with no words of ours shows the runtime's message. */
export const diagnosticText = (d: PreviewDiagnostic): string => {
  switch (d.code) {
    case "deliver_needs_tools":
      return t("promptTree.diagDeliverNeedsTools")
    case "hat_needs_tools":
      return t("promptTree.diagHatNeedsTools")
    case "reasoning_unsigned":
      return t("promptTree.diagReasoningUnsigned")
    default:
      return d.message
  }
}

export const reusePreviewOutline = (
  previous: PreviewNarrateResult | undefined,
  next: PreviewNarrateResult,
): PreviewNarrateResult =>
  previous
    ? {
        ...next,
        messages: shareJson(previous.messages, next.messages),
        wiredMessages: shareJson(previous.wiredMessages, next.wiredMessages),
        traces: shareJson(previous.traces, next.traces),
        omitted: shareJson(previous.omitted, next.omitted),
        ...(next.wrap && { wrap: shareJson(previous.wrap, next.wrap) }),
      }
    : next

/** Filter author-only hidden-field conditions and locked resources for play-entry previews while preserving unchanged
 *  references. The template alone has neither, and passes through. */
export const scrubPlayPreview = (r: PreviewNarrateResult): PreviewNarrateResult => {
  if (r.facet === "hat") return r
  const hidden = new Set(r.fields.filter((f) => f.hidden).map((f) => f.path.replace(/^fields\./, "")))
  const secret = (s: SourceRef | undefined) =>
    hidden.size > 0 && !!s?.whenDetails?.some((d) => hidden.has(d.path.replace(/^fields\./, "")))
  const scrub = <S extends SourceRef | undefined>(s: S): S => {
    if (!s || !secret(s)) return s
    const { when: _w, whenText: _t, whenResult: _r, whenDetails: _d, ...rest } = s
    return rest as S
  }

  const scrubTraces = (list: readonly MessageTrace[]): readonly MessageTrace[] => {
    if (hidden.size === 0) return list
    let tracesChanged = false
    const nextTraces = list.map((tr) => {
      const source = scrub(tr.source)
      let spansChanged = false
      const nextSpans = tr.spans.map((sp) => {
        const spSource = scrub(sp.source)
        if (spSource === sp.source) return sp
        spansChanged = true
        return { ...sp, source: spSource }
      })
      if (source === tr.source && !spansChanged) return tr
      tracesChanged = true
      return { ...tr, source, spans: spansChanged ? nextSpans : tr.spans }
    })
    return tracesChanged ? nextTraces : list
  }
  const traces = scrubTraces(r.traces)
  const wrapTraces = r.wrap && scrubTraces(r.wrap.traces)
  const omitted =
    hidden.size > 0 && r.omitted.some((o) => secret(o.source)) ? r.omitted.filter((o) => !secret(o.source)) : r.omitted

  return {
    ...r,
    traces,
    ...(r.wrap && wrapTraces !== r.wrap.traces && { wrap: { ...r.wrap, traces: wrapTraces! } }),
    omitted,
    resources: r.resources
      .filter((res) => res.unlockedLayer > 0)
      .map((res) => ({
        ...res,
        layers: res.layers?.filter((layer) => layer.unlocked),
        sections: res.sections.filter((s) => s.inCatalog || s.resident || s.deliveredThisTurn),
        unlockGates: [],
        offerGate: undefined,
      })),
  }
}

/** Human-readable display label for a SourceRef. */
export const sourceLabel = (source: SourceRef): string =>
  source.label ??
  source.fragmentId ??
  source.entryId ??
  source.hatName ??
  source.personaName ??
  source.packName ??
  source.path ??
  source.kind

/** Computes region character sums up to each cache breakpoint for a list of traces. */
export const breakpointChars = (
  traces: readonly MessageTrace[],
  messages: readonly Message[],
): ReadonlyMap<number, number> => {
  const out = new Map<number, number>()
  let acc = 0
  for (let i = 0; i < traces.length; i++) {
    const tr = traces[i]
    const len = messages[i] ? messageText(messages[i]).length || tr.chars : tr.chars
    acc += len
    if (tr.breakpoint) {
      out.set(tr.index, acc)
      acc = 0
    }
  }
  return out
}

// Automatically drop per-tab Prompt Tree memory and manuscript stashes when a tab is closed.
registry.subscribe(tabs, (s) => {
  const alive = new Set(s.list.map((t) => t.id))
  for (const id of memories.keys()) {
    if (!alive.has(id)) clearPromptTreeMemory(id)
  }
})
