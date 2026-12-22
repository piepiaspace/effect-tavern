import type { ProductId } from "@effect-tavern/runtime/src/ids.ts"
// Writing pack assets and the single-card assembly shown in Settings and Writing.
import type { Gate, LoreEntry } from "@effect-tavern/runtime/src/card.ts"
import { policy } from "@effect-tavern/runtime/src/lore.ts"
import type { Fragment } from "@effect-tavern/runtime/src/fragment.ts"
import type { Layer, PackEntry, PaletteTag } from "@effect-tavern/runtime/src/layer.ts"
import type { EntrySection } from "@effect-tavern/runtime/src/lore.ts"
import { holes, isManagedName } from "@effect-tavern/runtime/src/names.ts"
import type { Theater } from "@effect-tavern/runtime/src/theater.ts"
import { type Key, t } from "./i18n.ts"

const PALETTE_LABEL: Record<PaletteTag, () => string> = {
  perspective: () => t("prompts.perspective"),
  echo: () => t("prompts.echo"),
  agency: () => t("prompts.agency"),
  length: () => t("prompts.length"),
}
export const paletteLabel = (tag: PaletteTag) => PALETTE_LABEL[tag]()

export const MAX_ENTRY_SECTIONS = 8

export type PackSection = typeof EntrySection.Type
export type ReferenceEntry = PackEntry
export type PromptMode = "always" | "auto" | "manual"
/** Where an entry is filed: by its delivery, or under its condition whatever its delivery. */
export type PromptShelf = PromptMode | "conditional"
export type PromptPosition = "head" | "tail"
export type PromptResidency = "window" | "turn" | "permanent"
export type PromptSource = "pack" | "card"

export const entryModeOf = (
  e: Pick<ReferenceEntry, "access" | "activation">,
  source: PromptSource = "pack",
): PromptMode => {
  const p = policy(source, e)
  return p.activation === "always" ? "always" : !p.access.model ? "manual" : "auto"
}

/** Sanitize an entry or section slug so it never contains `/` (pack separator) or `#` (section separator). */
export const cleanEntrySlug = (raw: string): string =>
  raw
    .trim()
    .replace(/[/#\s]+/g, "-")
    .replace(/^-+|-+$/g, "")

/** Normalize a reference entry for persistence: strips blank optional front-matter fields and empty sections,
 *  guarantees unique `#`-free section slugs, and caps sections at `MAX_ENTRY_SECTIONS`. */
export const cleanReferenceEntry = (
  e: ReferenceEntry,
  fallbackId: string,
  source: PromptSource = "pack",
): ReferenceEntry | undefined => {
  const seen = new Set<string>()
  const sections: PackSection[] = []
  for (const s of (e.sections ?? []).slice(0, MAX_ENTRY_SECTIONS)) {
    const sText = s.text.trim()
    if (!sText) continue
    const base = cleanEntrySlug(s.id) || `sec-${sections.length + 1}`
    let sid = base
    let n = 2
    while (seen.has(sid)) sid = `${base}-${n++}`
    seen.add(sid)
    const sTitle = s.title?.trim()
    sections.push({
      id: sid,
      ...(sTitle && { title: sTitle }),
      text: s.text,
    })
  }
  const text = e.text.trim()
  if (!text && !sections.length) return undefined
  const title = e.title?.trim()
  const summary = e.summary?.trim()
  const judge = e.judge?.trim()
  const id = cleanEntrySlug(e.id) || fallbackId
  const p = policy(source, e)
  const mode = entryModeOf(e, source)
  const access =
    mode === "manual"
      ? { model: false, player: true }
      : mode === "always"
        ? { model: true, player: false }
        : { model: true, player: p.access.player }
  const activation = mode === "always" ? ("always" as const) : ("on_demand" as const)
  const residency = e.residency ?? (mode === "manual" ? "turn" : p.residency)
  const at = mode === "always" && !sections.length && e.at === "tail" ? ("tail" as const) : undefined
  return {
    id,
    ...(title && { title }),
    ...(summary && { summary }),
    ...(judge && mode === "auto" && { judge }),
    ...(e.tag && { tag: e.tag }),
    text: e.text,
    ...(at && { at }),
    ...(sections.length && { sections }),
    access,
    activation,
    residency,
  }
}

/** What a player's theater is for: 输入建议 (a list offered above the input box) or 小剧场 (any other). */
export type ProductKind = "composer" | "theater"
export const KIND_LABEL: Record<ProductKind, Key> = {
  composer: "writing.kindComposer",
  theater: "writing.kindTheater",
}
/** A row's kind by its declaration. */
export const productKind = (p: Pick<Theater, "surface">): ProductKind =>
  p.surface === "composer" ? "composer" : "theater"
/** Switching kinds replaces the structural fields of the theater (JSON drops the undefined keys). */
const kindFields = (kind: ProductKind, trigger: "demand" | "turn"): Omit<Theater, "id" | "text"> => {
  const none = { surface: undefined, schema: undefined, trigger: undefined }
  if (kind === "composer")
    return { ...none, surface: "composer", schema: { type: "array", items: { type: "string" }, maxItems: 4 } }
  return { ...none, trigger }
}

/** The proper-noun holes in a row's own texts, plus any keys already in `p.names`. */
export const packHoles = (p: Partial<Layer>): string[] => {
  const entries = p.entries ?? []
  const text = [
    ...entries.flatMap((x) => [
      x.title ?? "",
      x.summary ?? "",
      x.judge ?? "",
      x.text,
      ...(x.sections ?? []).flatMap((s) => [s.title ?? "", s.text]),
    ]),
    ...(p.theaters ?? []).flatMap((x) => [x.text, x.judge ?? ""]),
    ...(p.snippets ?? []).flatMap((x) => [x.text, x.after ?? ""]),
    ...(p.polish?.judges ?? []).flatMap((j) => [j.label, j.judge]),
  ].join("\n")
  const found = holes(text)
  for (const k of Object.keys(p.names ?? {})) if (!found.includes(k)) found.push(k)
  return found.filter((key) => !isManagedName(key))
}

export const withPackName = <R extends { names?: Layer["names"] }>(p: R, key: string, value: string): R => {
  const v = value.trim()
  const { [key]: _, ...rest } = p.names ?? {}
  const next = v ? { ...rest, [key]: v } : rest
  const { names: _n, ...base } = p
  return (Object.keys(next).length ? { ...base, names: next } : base) as R
}

export const writingLine = (id: string | null | undefined, packs: readonly Layer[]) => {
  const pack = packs.find((p) => p.id === id)
  return pack ? pack.name || t("prompts.untitled") : t("writing.noPack")
}

export interface ProductEditDraft {
  id: ProductId
  isNew: boolean
  kind: ProductKind
  label: string
  text: string
  trigger: "demand" | "turn"
  judge?: string
}

export function editedProduct(original: Theater | undefined, draft: ProductEditDraft): Theater {
  const { judge: _, ...fields } =
    original && draft.kind === productKind(original) ? original : kindFields(draft.kind, draft.trigger)
  const auto = draft.kind === "composer" || (draft.kind === "theater" && draft.trigger === "turn")
  const judge = auto && draft.judge?.trim()
  return {
    ...fields,
    id: draft.id,
    label: draft.label.trim(),
    text: draft.text.trim(),
    on: original ? original.on : false,
    ...(draft.kind === "theater" && { trigger: draft.trigger }),
    ...(judge && { judge }),
  }
}

/** The row without its id or the install's default mark (JSON drops an undefined key): what an import sends back
 *  under a new id. */
export const serializePack = (p: Layer & { default?: boolean }): string =>
  JSON.stringify({ ...p, id: undefined, default: undefined }, null, 2) + "\n"

// ───────── Unified Prompts workbench projection (`Layer.entries` & `Card.fiction` / `Card.lore`) ─────────
export interface PromptSection {
  id: string
  title: string
  body: string
}

export type PromptOrigin =
  | { kind: "entry"; raw: PackEntry; baseline: string }
  | { kind: "lore"; raw: LoreEntry; baseline: string }
  | { kind: "fiction"; raw: Fragment; baseline: string }

export interface PromptItem {
  id: string
  tag?: PaletteTag
  title: string
  body: string
  enabled: boolean
  mode: PromptMode
  hint: string
  judge?: string
  position: PromptPosition
  residency: PromptResidency
  playerAccess: boolean
  sections: PromptSection[]
  /** Multi-layer card lore bodies (`layers.length > 1`); `body` mirrors `layers[0]`. */
  layers?: string[]
  narrationOnly?: boolean
  /** Card entries: when the author wants it in play, in their own words. */
  condition?: string
  /** Card entries: the family it is shown under. */
  group?: string
  /** A conditional entry's gate, `none` when only its words say so; absent on an entry with no condition. */
  gate?: Gate
  from?: PromptOrigin
}

export const isMultiLayer = (item: PromptItem) => (item.layers?.length ?? 0) > 1

export const isEmptyPrompt = (item: PromptItem) =>
  isMultiLayer(item)
    ? !item.layers!.some((l) => l.trim()) && !item.sections.some((s) => s.body.trim())
    : !item.body.trim() && !item.sections.some((s) => s.body.trim())

export const shelfOf = (item: PromptItem): PromptShelf => (item.gate ? "conditional" : item.mode)

/** Whether the author may still take the condition off: a wired gate and layers are more than their words. */
export const canDropCondition = (item: PromptItem) => item.gate !== "wired" && !isMultiLayer(item)

export const groupOf = (item: PromptItem): string => item.group?.trim() ?? ""

/** A list's rows, each entry its own or folded into its group. A group stands where its first member does: the card's
 *  own order is the request's, and no entry moves for a name. */
export const groupedRows = (items: readonly PromptItem[]) => {
  const out: { id: string; group: string; items: PromptItem[] }[] = []
  for (const item of items) {
    const group = groupOf(item)
    const at = group ? out.find((row) => row.group === group) : undefined
    if (at) at.items.push(item)
    else out.push({ id: item.id, group, items: [item] })
  }
  return out
}

/** Files `item` under `to`. A condition put on closes the gate until an agent writes one, and taken off goes with its
 *  gate; the words it had are answered, for the author who puts it back (`spoken`). */
export const shelve = (item: PromptItem, to: PromptShelf, source: PromptSource, spoken: string): string => {
  if (to === "conditional") {
    item.gate = "never"
    item.condition = spoken || undefined
    // a new entry written for a condition is a passage of the narration; one the card has stays what it is
    if (!item.from && item.mode === "always" && !item.sections.length) item.narrationOnly = true
    if (!item.narrationOnly) item.position = "head"
    return spoken
  }
  const words = item.gate ? (item.condition ?? "") : spoken
  if (item.gate) {
    item.gate = undefined
    item.condition = undefined
    if (!item.from) item.narrationOnly = false
  }
  const prev = item.mode
  if (prev === to) return words
  item.mode = to
  if (to !== "always") item.narrationOnly = false
  if (to === "manual") {
    item.residency = "turn"
    item.playerAccess = true
  } else if (to === "auto") {
    if (prev === "manual") item.residency = "window"
    item.playerAccess = policy(source, { activation: "on_demand" }).access.player
  } else {
    if (item.residency === "turn") item.residency = "window"
    item.playerAccess = false
  }
  return words
}

/** A wish on the card that no gate carries out yet (runtime condition-lint.ts says the same of the saved card). */
export const awaitsGate = (item: PromptItem) =>
  item.gate !== undefined && item.gate !== "wired" && item.enabled && !!item.condition?.trim() && !isEmptyPrompt(item)

export const promptBaseline = (item: Omit<PromptItem, "id" | "from">): string =>
  JSON.stringify([
    item.title,
    item.body,
    item.enabled,
    item.mode,
    item.hint,
    item.judge ?? "",
    item.tag ?? "",
    item.position,
    item.residency,
    item.playerAccess,
    item.sections.map((s) => [s.id, s.title, s.body]),
    item.layers ?? [],
    !!item.narrationOnly,
    item.condition ?? "",
    item.group ?? "",
    item.gate ?? "",
  ])

export const uniqueUiId = (base: string, used: Set<string>): string => {
  let id = base
  let n = 2
  while (used.has(id)) id = `${base}-${n++}`
  used.add(id)
  return id
}

/** Project a pack's `entries` into one flat `PromptItem[]` list while keeping each item's `from` origin
 *  and baseline snapshot so untouched items round-trip byte-for-byte without drifting checkpoints. */
export const promptsOf = (pack: Layer & { default?: boolean }): PromptItem[] => {
  const out: PromptItem[] = []
  const usedIds = new Set<string>()

  for (const e of pack.entries ?? []) {
    const p = policy("pack", e)
    const mode = entryModeOf(e, "pack")
    const fields: Omit<PromptItem, "id" | "from"> = {
      title: e.title ?? "",
      tag: e.tag,
      body: e.text,
      enabled: e.enabled !== false,
      mode,
      hint: e.summary ?? "",
      ...(e.judge && { judge: e.judge }),
      position: e.at === "tail" ? "tail" : "head",
      residency: p.residency,
      playerAccess: p.access.player,
      sections: (e.sections ?? []).map((s, si) => ({
        id: s.id || `sec-${si + 1}`,
        title: s.title ?? "",
        body: s.text,
      })),
    }
    out.push({
      id: uniqueUiId(`entry:${e.id}`, usedIds),
      ...fields,
      from: { kind: "entry", raw: e, baseline: promptBaseline(fields) },
    })
  }

  return out
}

/** Write edited `PromptItem[]` back onto `pack`, keeping untouched rows verbatim via `from.raw`
 *  and dropping blank new drafts. */
export const layerOf = <R extends Layer & { default?: boolean }>(
  pack: R,
  items: readonly PromptItem[],
  written?: Map<string, PromptOrigin>,
): R => {
  const nextEntries: PackEntry[] = []
  const usedEntryIds = new Set<string>()

  // Reserve stored IDs so new items cannot claim an edited entry’s ID.
  for (const item of items) {
    if (item.from?.kind !== "entry") continue
    usedEntryIds.add(item.from.raw.id)
  }

  for (const item of items) {
    const untouched = item.from?.kind === "entry" && promptBaseline(item) === item.from.baseline
    if (untouched && item.from?.kind === "entry") {
      nextEntries.push(item.from.raw)
      continue
    }

    const at =
      item.mode === "always" && item.sections.length === 0 && item.position === "tail" ? ("tail" as const) : undefined
    const rawEntry: PackEntry = {
      id: item.from?.raw.id ?? item.id,
      ...(item.title.trim() && { title: item.title.trim() }),
      ...(item.hint.trim() && { summary: item.hint.trim() }),
      ...(item.judge && { judge: item.judge }),
      ...(item.tag && { tag: item.tag }),
      text: item.body,
      ...(at && { at }),
      ...(item.sections.length > 0 && {
        sections: item.sections.map((s) => ({
          id: s.id,
          ...(s.title.trim() && { title: s.title.trim() }),
          text: s.body,
        })),
      }),
      access:
        item.mode === "manual"
          ? { model: false, player: true }
          : item.mode === "always"
            ? { model: true, player: false }
            : { model: true, player: item.playerAccess },
      activation: item.mode === "always" ? "always" : "on_demand",
      residency: item.residency,
    }

    const cleaned = cleanReferenceEntry(rawEntry, `entry-${nextEntries.length + 1}`, "pack")
    if (!cleaned) continue

    const uid = item.from?.raw.id ?? uniqueUiId(cleaned.id, usedEntryIds)

    const entry = { ...cleaned, id: uid, ...(item.enabled === false && { enabled: false }) }
    written?.set(item.id, { kind: "entry", raw: entry, baseline: promptBaseline(item) })
    nextEntries.push(entry)
  }

  const out: Record<string, unknown> = { ...pack }
  if (nextEntries.length > 0) out.entries = nextEntries
  else delete out.entries
  return out as R
}
