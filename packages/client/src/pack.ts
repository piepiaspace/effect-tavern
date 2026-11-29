// Pure helpers for `Layer` and `Local` rows (Settings → 写作包 and the Writing page):
// - `packHoles` and `withPackName` for proper-noun defaults on any row (`Layer` or `Local`);
// - `cardNameKeys`, `orderedPacks`, `toggleMount`, `withProductPatch`, `withoutProductPatch` for the Writing page;
// - `fillKnown` for filling `{{key}}` holes from `cardView.layer.names` when displaying a greeting or inserting a snippet;
// - `serializePack` for exporting a pack as a JSON file (an import is the server's decode of that file).
import type { LoreEntry } from "@effect-tavern/runtime/src/card.ts"
import { policy } from "@effect-tavern/runtime/src/context.ts"
import type { Fragment } from "@effect-tavern/runtime/src/fragment.ts"
import type { Layer, Local, PackEntry } from "@effect-tavern/runtime/src/layer.ts"
import type { EntrySection } from "@effect-tavern/runtime/src/lore.ts"
import { expand, holes } from "@effect-tavern/runtime/src/names.ts"
import type { ProductPatch } from "@effect-tavern/runtime/src/product.ts"
import type { Key } from "./i18n.ts"

export const MAX_ENTRY_SECTIONS = 8

export type PackSection = typeof EntrySection.Type
export type ReferenceEntry = PackEntry
export type PromptMode = "always" | "auto" | "manual"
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
    const base = cleanEntrySlug(s.id) || cleanEntrySlug(s.title ?? "") || `sec-${sections.length + 1}`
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
  const id = cleanEntrySlug(e.id) || cleanEntrySlug(title ?? "") || fallbackId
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
    text: e.text,
    ...(at && { at }),
    ...(sections.length && { sections }),
    access,
    activation,
    residency,
  }
}

/** What a player's product is for (docs/harness-neutralization-brief.md §4.2): 记忆摘要 (a chronicle), 输入建议 (a
 *  theater list offered above the input box) or 小剧场 (any other theater). */
export type ProductKind = "chronicle" | "composer" | "theater"
export const PRODUCT_KINDS: readonly ProductKind[] = ["chronicle", "composer", "theater"]
export const KIND_LABEL: Record<ProductKind, Key> = {
  chronicle: "writing.kindContext",
  composer: "writing.kindComposer",
  theater: "writing.kindTheater",
}
/** A row's kind by its declaration; a patch, which declares nothing, is a 小剧场 as a new id is (layer.ts `patched`). */
export const productKind = (p: Pick<ProductPatch, "role" | "surface">): ProductKind =>
  p.role === "chronicle" ? "chronicle" : p.surface === "composer" ? "composer" : "theater"
/** Switching kinds replaces the structural fields of the product (`withProductPatch` drops undefined keys). */
export const kindFields = (kind: ProductKind, trigger: "demand" | "turn"): Omit<ProductPatch, "id"> => {
  const none = { surface: undefined, fold: undefined, feed: undefined, trigger: undefined }
  if (kind === "chronicle") return { ...none, role: "chronicle", shape: { kind: "text" }, fold: "append", feed: true }
  if (kind === "composer") return { ...none, role: "theater", surface: "composer", shape: { kind: "list", max: 4 } }
  return { ...none, role: "theater", shape: { kind: "text" }, trigger }
}

/** Fills every `{{key}}` that `names` has a value for, leaving any unfilled hole as written. */
export const fillKnown = (text: string, names?: Readonly<Record<string, string>>): string =>
  names ? expand(text, names) : text

/** The proper-noun holes in a row's own texts, plus any keys already in `p.names`. */
export const packHoles = (p: Partial<Layer>): string[] => {
  const entries = p.entries ?? []
  const text = [
    ...entries.flatMap((x) => [
      x.title ?? "",
      x.summary ?? "",
      x.text,
      ...(x.sections ?? []).flatMap((s) => [s.title ?? "", s.text]),
    ]),
    ...(p.products ?? []).map((x) => x.text ?? ""),
    ...(p.snippets ?? []).flatMap((x) => [x.text, x.after ?? ""]),
  ].join("\n")
  const found = holes(text)
  for (const k of Object.keys(p.names ?? {})) if (!found.includes(k)) found.push(k)
  return found.filter((key) => key !== "user")
}

export const withPackName = <R extends Layer>(p: R, key: string, value: string): R => {
  const v = value.trim()
  const { [key]: _, ...rest } = p.names ?? {}
  const next = v ? { ...rest, [key]: v } : rest
  const { names: _n, ...base } = p
  return (Object.keys(next).length ? { ...base, names: next } : base) as R
}

/** The proper-noun keys shown on the Writing page: `holes ∪ Object.keys(names)`, strictly from `GET /card`, sorted: a
 *  key filled leaves `holes` for `names`, and its field stays where it was. */
export const cardNameKeys = (
  unfilledHoles: readonly string[] | undefined,
  mergedNames: Readonly<Record<string, string>> | undefined,
): string[] =>
  [...new Set([...(unfilledHoles ?? []), ...Object.keys(mergedNames ?? {})])].filter((key) => key !== "user").sort()

/** The install's packs, mounted first in their mount order, then the rest. */
export const orderedPacks = <P extends Layer>(all: readonly P[], mountedIds: readonly string[] = []): P[] => {
  const byId = new Map(all.map((p) => [p.id, p]))
  const mounted = mountedIds.map((id) => byId.get(id)).filter((p): p is P => p !== undefined)
  const seen = new Set(mounted.map((p) => p.id))
  return [...mounted, ...all.filter((p) => !seen.has(p.id))]
}

export const toggleMount = (l: Local, packId: string): Local => {
  const cur = l.mounts ?? []
  const next = cur.includes(packId) ? cur.filter((id) => id !== packId) : [...cur, packId]
  const { mounts: _, ...rest } = l
  return next.length ? { ...rest, mounts: next } : rest
}

export const withProductPatch = (list: readonly ProductPatch[] | undefined, item: ProductPatch): ProductPatch[] => {
  const cur = list ?? []
  const idx = cur.findIndex((p) => p.id === item.id)
  const clean = (p: ProductPatch) =>
    Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) as ProductPatch
  return idx >= 0 ? cur.map((p, i) => (i === idx ? clean({ ...p, ...item }) : p)) : [...cur, clean(item)]
}

export const withoutProductPatch = (list: readonly ProductPatch[] | undefined, id: string): ProductPatch[] =>
  (list ?? []).filter((p) => p.id !== id)

/** 恢复默认 on a player's row: the patch for `id` loses its label, text and trigger and keeps its `on`; left with only its id, it goes. */
export const withoutProductText = (list: readonly ProductPatch[] | undefined, id: string): ProductPatch[] =>
  (list ?? []).flatMap((p) => {
    if (p.id !== id) return [p]
    const { label: _l, text: _t, trigger: _tr, ...rest } = p
    return Object.keys(rest).length > 1 ? [rest] : []
  })

/** What the Writing page's product dialog saves: only a label, text or trigger that is non-empty and not what is shown
 *  (a card's item shows no text, so any typed text goes); no `shown` is a new 小剧场, which needs text and starts off;
 *  nothing changed is undefined. */
export const productEdit = (
  shown: { id: string; label?: string; text?: string; trigger?: "demand" | "turn" } | undefined,
  id: string,
  label: string,
  text: string,
  trigger?: "demand" | "turn",
): ProductPatch | undefined => {
  const l = label.trim()
  const x = text.trim()
  const shownTrigger = shown?.trigger ?? "turn"
  const patch = {
    ...(l && l !== (shown?.label ?? shown?.id)?.trim() && { label: l }),
    ...(x && x !== shown?.text?.trim() && { text: x }),
    ...(trigger !== undefined && (shown ? trigger !== shownTrigger : trigger === "demand") && { trigger }),
  }
  if (!shown) return x ? { id, ...patch, on: false } : undefined
  return Object.keys(patch).length ? { id, ...patch } : undefined
}

export interface ProductEditDraft {
  id: string
  isNew: boolean
  kind: ProductKind
  label: string
  text: string
  trigger: "demand" | "turn"
}

/** Both editors preserve a declaration's shape and folding policy on ordinary edits. */
export function editedProduct(
  shown: ProductPatch | undefined,
  draft: ProductEditDraft,
  canChangeKind: boolean,
  canSetTrigger: boolean,
): ProductPatch | undefined {
  const patch = productEdit(shown, draft.id, draft.label, draft.text, canSetTrigger ? draft.trigger : undefined)
  if (draft.isNew ? !!patch : canChangeKind && shown && draft.kind !== productKind(shown))
    return { ...kindFields(draft.kind, draft.trigger), id: draft.id, ...patch }
  return patch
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
  title: string
  body: string
  enabled: boolean
  mode: PromptMode
  hint: string
  position: PromptPosition
  residency: PromptResidency
  playerAccess: boolean
  sections: PromptSection[]
  /** Multi-layer card lore bodies (`layers.length > 1`); `body` mirrors `layers[0]`. */
  layers?: string[]
  narrationOnly?: boolean
  from?: PromptOrigin
}

export const isGeneratedSlug = (id: string) => /^(ref|entry|sec|req|prompt|chapter|fiction)-[0-9a-z-]+$/i.test(id)

export const promptBaseline = (item: Omit<PromptItem, "id" | "from">): string =>
  JSON.stringify([
    item.title,
    item.body,
    item.enabled,
    item.mode,
    item.hint,
    item.position,
    item.residency,
    item.playerAccess,
    item.sections.map((s) => [s.id, s.title, s.body]),
    item.layers ?? [],
    !!item.narrationOnly,
  ])

export const uniqueUiId = (base: string, used: Set<string>): string => {
  let id = base
  let n = 2
  while (used.has(id)) id = `${base}-${n++}`
  used.add(id)
  return id
}

export const stripUiPrefix = (id: string) => id.replace(/^(entry|lore|fiction):/, "")

/** Project a pack's `entries` into one flat `PromptItem[]` list while keeping each item's `from` origin
 *  and baseline snapshot so untouched items round-trip byte-for-byte without drifting checkpoints. */
export const promptsOf = (pack: Layer & { default?: boolean }): PromptItem[] => {
  const out: PromptItem[] = []
  const usedIds = new Set<string>()

  for (const e of pack.entries ?? []) {
    const p = policy("pack", e)
    const mode = entryModeOf(e, "pack")
    const fields: Omit<PromptItem, "id" | "from"> = {
      title: e.title ?? (!isGeneratedSlug(e.id) ? e.id : ""),
      body: e.text,
      enabled: e.enabled !== false,
      mode,
      hint: e.summary ?? "",
      position: e.at === "tail" ? "tail" : "head",
      residency: p.residency,
      playerAccess: p.access.player,
      sections: (e.sections ?? []).map((s, si) => ({
        id: s.id || `sec-${si + 1}`,
        title: s.title ?? (!isGeneratedSlug(s.id) ? s.id : ""),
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

  // Reserve untouched IDs first so new/renamed items never collide with them.
  for (const item of items) {
    if (item.from?.kind !== "entry" || promptBaseline(item) !== item.from.baseline) continue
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
      id:
        item.from?.kind === "entry"
          ? item.from.raw.id
          : cleanEntrySlug(item.title) || cleanEntrySlug(stripUiPrefix(item.id)) || `entry-${nextEntries.length + 1}`,
      ...(item.title.trim() && { title: item.title.trim() }),
      ...(item.hint.trim() && { summary: item.hint.trim() }),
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

    let uid = cleaned.id
    let n = 2
    while (usedEntryIds.has(uid)) uid = `${cleaned.id}-${n++}`
    usedEntryIds.add(uid)

    const entry = { ...cleaned, id: uid, ...(item.enabled === false && { enabled: false }) }
    written?.set(item.id, { kind: "entry", raw: entry, baseline: promptBaseline(item) })
    nextEntries.push(entry)
  }

  const out: Record<string, unknown> = { ...pack }
  if (nextEntries.length > 0) out.entries = nextEntries
  else delete out.entries
  return out as R
}
