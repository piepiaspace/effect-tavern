import { PALETTE_TAGS } from "./palette.ts"
export { PALETTE_TAGS, PALETTE_LIMIT } from "./palette.ts"
import { entryResourceId, type CardId, type ProductId } from "./ids.ts"
// Resolve the card and its single selected writing pack.
import { fixedPosition } from "./lore.ts"
import { normalizeLore, personaName, wornPersona, type Card, type CardPersona } from "./card.ts"
import { cardTextSlots } from "./card-slots.ts"
import type { Format, Fragment, Snippet, Slotted } from "./fragment.ts"
import { expand, INVALID_NAME, unfilled, USER_NAME, type Names } from "./names.ts"
import type { Entry as LexiconEntry, PolishConfig } from "./polish.ts"
import {
  checkTheater,
  composersFor,
  initialProductMode,
  isComposerTheater,
  productChoiceKey,
  type Catalog,
  type ProductRunMode,
  type Theater,
  validateTheater,
} from "./theater.ts"
export { initialProductMode, productChoiceKey, ProductRunMode } from "./theater.ts"
export {
  decodeLayer,
  decodeLocal,
  decodeStoredLayer,
  entryProblem,
  entryTexts,
  Layer,
  Local,
  nameProblem,
  PackEntry,
  packIdCollections,
  PackPaletteError,
  paletteIssues,
  type PaletteTag,
} from "./pack-schema.ts"
import { entryProblem, entryTexts, nameProblem, type Layer, type PackEntry } from "./pack-schema.ts"
export {
  PersonaChoice,
  StoredPersonaChoice,
  StoryPaletteChoices,
  StoryProductChoices,
  StoryNarratorChoice,
  StoredStoryNarratorChoice,
  StoryChoices,
  StoryChoicesDraft,
  normalizeNarratorChoice,
  initialPalette,
  initialProducts,
  initialPersonaChoice,
  cleanStoryNames,
  defaultStoryChoices,
  changeChoices,
  isCardChoice,
} from "./story-choices.ts"
import type { PersonaChoice, StoryPaletteChoices, StoryProductChoices } from "./story-choices.ts"
import type { OmittedItem, SourceRef } from "./trace.ts"

// ───────── resolve ─────────
export interface Rows {
  pack?: Layer | undefined
  /** Explicit 3-way persona choice (`card` | `persona` | `none`). When omitted, falls back to inline `persona` or card persona. */
  personaChoice?: PersonaChoice | undefined
  /** Resolved library persona record (or direct inline persona). `null` silences even a card's own persona. */
  persona?: { id?: string; name: string; text: string } | null | undefined
  /** Story-bound name bindings (replaces `Local.names`). */
  names?: Names | undefined
  /** Story-bound palette selections, keyed by `PaletteTag` -> entry id or `null`. */
  palette?: StoryPaletteChoices | undefined
  /** Story-bound product run modes, keyed by `${from}:${productId}`. */
  products?: StoryProductChoices | undefined
  /** True when resolving an existing persisted story: master `"auto"` theaters added after snapshotting resolve to `"manual"`. */
  persistedProducts?: boolean | undefined
}
export type From = string // "card" | "story" | "harness" | a pack's id
export type Item<T> = T & { from: From; persona?: CardPersona }
export type ResolvedTheater = Item<Theater> & {
  mode: ProductRunMode
  rawText?: string // original wording when name expansion changed the text
}
export interface Resolved {
  standing: Slotted[] // fixed entry bodies shared by every stage
  frame: Item<Fragment>[] // effective persona
  tail: Item<Fragment>[]
  theaters: ResolvedTheater[]
  /** The composer theater that has the place above the input box; none when no theater contends for it. */
  composerSlot?: ProductId
  entries: Item<PackEntry>[] // the lookup index's player-layer entries
  lexicon: Item<LexiconEntry>[]
  polish?: PolishConfig | undefined
  snippets: Item<Snippet>[]
  format: Item<Format>[]
  names: Names
  holes: string[] // the holes nothing fills yet, in order of first appearance
  dropped: { from: From; kind: "name" | "entry"; id: string; why: string }[]
}

export interface ResolvedTrace {
  resolved: Resolved
  omitted: OmittedItem[]
  sources: {
    frame: readonly SourceRef[]
    tail: readonly SourceRef[]
    entries: Readonly<Record<string, SourceRef>>
  }
}

/** What a writing pack polishes by, over a lexicon of its own (a card's): the pack's entries beside it, one with the same
 *  pattern taking its place, and the pack's polish config with its judges' names filled. A story's layer and a polish
 *  asked with a pack alone (capabilities/polish.ts) read it here. */
export const packPolish = (
  lexicon: readonly LexiconEntry[],
  pack: Pick<Layer, "id" | "lexicon" | "polish"> | undefined,
  names: Names,
): { lexicon: Item<LexiconEntry>[]; polish?: PolishConfig } => {
  const packPatterns = new Set((pack?.lexicon ?? []).map((e) => e.pattern.trim()).filter(Boolean))
  return {
    lexicon: [
      ...lexicon.flatMap((e) => (packPatterns.has(e.pattern.trim()) ? [] : [{ ...e, from: "card" }])),
      ...(pack?.lexicon ?? []).map((e) => ({ ...e, from: pack!.id })),
    ],
    ...(pack?.polish && {
      polish: {
        ...pack.polish,
        ...(pack.polish.judges && {
          judges: pack.polish.judges.map((j) => ({
            ...j,
            label: expand(j.label, names),
            judge: expand(j.judge, names),
          })),
        }),
      },
    }),
  }
}

/** The names `layers` bind, a later one over an earlier; what cannot be a name is left out. */
export const namesOf = (...layers: readonly (Names | undefined)[]): Names =>
  Object.fromEntries(
    layers.flatMap((layer) => Object.entries(layer ?? {})).filter(([key, value]) => !nameProblem(key, value)),
  )

/** The outputs a card and its pack put in play, the card's first, each with the mode it runs in. The pack's gives way
 *  to the card's of the same id; the place above the input box is one slot, and a card with any composer output of its
 *  own, on or off, has it whole. `persisted`: the choices are a story's own, so an output its card or pack gained since
 *  runs only when asked for. A layer is merged from it, and a client lists a story's outputs by it. */
export const theatersInPlay = <T extends Pick<Theater, "id" | "surface" | "on" | "trigger">>(
  card: {
    readonly theaters?: readonly T[] | undefined
    readonly views?: readonly { readonly consumes?: readonly string[] }[] | undefined
  },
  pack: { readonly id: From; readonly theaters?: readonly T[] | undefined } | undefined,
  products: StoryProductChoices | undefined,
  persisted?: boolean,
): { theaters: (Item<T> & { mode: ProductRunMode })[]; slot?: Item<T> } => {
  const withMode = (from: From, t: T): Item<T> & { mode: ProductRunMode } => {
    const key = productChoiceKey(from, t.id)
    const initial = initialProductMode(t)
    const mode =
      products && Object.hasOwn(products, key) ? products[key] : persisted && initial === "auto" ? "manual" : initial
    return { ...t, from, mode, on: mode !== "off", trigger: mode === "manual" ? "demand" : "turn" }
  }
  const cardIds = new Set(card.theaters?.map((t) => t.id))
  const cardComposer = card.theaters?.some(isComposerTheater)
  const ofPack = pack?.theaters?.filter((t) => !cardIds.has(t.id) && !(cardComposer && isComposerTheater(t)))
  const declared = [
    ...(card.theaters ?? []).map((t) => withMode("card", t)),
    ...(ofPack ?? []).map((t) => withMode(pack!.id, t)),
  ]
  const [slot, ...idle] = composersFor(declared, card.views)
  return { theaters: idle.length ? declared.filter((t) => !idle.includes(t)) : declared, ...(slot && { slot }) }
}

/** The one place a layer is merged. Playground can wear a writing pack without a card. */
export const resolveWithTrace = (
  card: Card | undefined,
  rows: Rows,
  meta: { cardId?: CardId; personaId?: string } = {},
): ResolvedTrace => {
  const dropped: Resolved["dropped"] = []
  const omitted: OmittedItem[] = []
  const pack = rows.pack
  const cardId = meta.cardId ?? card?.id
  const personaId = rows.persona?.id ?? meta.personaId
  const sourceOf = (kind: SourceRef["kind"], from: From, path: string, extra: Partial<SourceRef> = {}): SourceRef => {
    return {
      kind,
      from,
      ...(path && { path }),
      ...(kind === "pack" && { packId: from, packName: pack?.name }),
      ...(kind === "card" && cardId && { cardId }),
      ...extra,
    }
  }
  // ───────── names ─────────
  const { persona, useCard } = wornPersona(card, rows.persona, rows.personaChoice)
  const personaFrom: From = useCard ? "card" : "story"
  const pairs: [string, string][] = []
  const rejectName = (kind: SourceRef["kind"], from: From, key: string, raw: string, why: string, path: string) => {
    const source = sourceOf(kind, from, path, { label: key, rawText: raw })
    dropped.push({ from, kind: "name", id: key, why })
    omitted.push({
      category: "name",
      id: key,
      reason: "invalid",
      detail: why,
      preview: raw,
      source,
    })
  }
  const bindNames = (kind: SourceRef["kind"], from: From, declared?: Names) => {
    for (const [key, raw] of Object.entries(declared ?? {})) {
      const why = nameProblem(key, raw)
      if (!why) pairs.push([key, raw])
      else rejectName(kind, from, key, raw, why, `names.${key}`)
    }
  }
  bindNames("card", "card", card?.names)
  if (pack) bindNames("pack", pack.id, pack.names)
  bindNames("story", "story", rows.names)
  const rawName = persona?.name
  const boundName = personaName(persona)
  if (boundName) pairs.push([USER_NAME, boundName])
  else if (rawName?.trim())
    rejectName(useCard ? "card" : "persona", personaFrom, USER_NAME, rawName, INVALID_NAME, "persona.name")
  const names: Names = Object.fromEntries(pairs)

  const frameEntries: { item: Item<Fragment>; source: SourceRef }[] = []
  const profile = persona?.text ?? ""
  if (names.user || profile.trim()) {
    frameEntries.push({
      item: {
        id: "persona",
        label: "persona",
        from: personaFrom,
        persona: { ...(names.user && { name: rawName }), text: expand(profile, names).trim() },
      },
      source: sourceOf(useCard ? "card" : "persona", personaFrom, "persona.text", {
        rawText: profile,
        ...(useCard ? {} : { personaId, personaName: rawName }),
      }),
    })
  }
  for (const t of card?.theaters ?? []) validateTheater(t, card?.catalogs)
  const { slot, theaters: raw } = theatersInPlay<Theater>(card ?? {}, pack, rows.products, rows.persistedProducts)
  for (const t of raw) if (t.from !== "card") checkTheater(t)
  const asked = raw.map((t) => {
    const text = expand(t.text, names)
    const { judge: rawJudge, ...bare } = t
    const judge = rawJudge?.trim() ? expand(rawJudge.trim(), names) : undefined
    const q = judge === undefined ? bare : { ...bare, judge }
    return text === t.text ? q : { ...q, text, rawText: t.text }
  })

  // ───────── entries, the quick inputs, the format keys, the lexicon ─────────
  // `/` joins row and entry, `#` joins entry and section: an entry id holding either is refused; sections mirror card
  // lore's ceiling (8) and non-empty unique `#`-free ids with non-empty text.
  if (pack && rows.palette) {
    for (const tag of PALETTE_TAGS) {
      if (!Object.hasOwn(rows.palette, tag)) continue
      const selected = rows.palette[tag]
      if (selected == null) continue
      const found = pack.entries?.some((e) => e.tag === tag && e.id === selected)
      if (!found) {
        const why = `selected ${tag} entry "${selected}" is missing from pack "${pack.name}"`
        const source = sourceOf("pack", pack.id, `entries.${selected}`, {
          label: tag,
          entryId: `${pack.id}/${selected}`,
        })
        dropped.push({ from: pack.id, kind: "entry", id: selected, why })
        omitted.push({ category: "entry", id: selected, label: tag, reason: "invalid", detail: why, source })
      }
    }
  }
  const written =
    pack?.entries?.flatMap((e) => {
      const from = pack.id
      const label = e.title?.trim()
      const why = entryProblem(e)
      if (e.tag !== undefined) {
        const hasChoice =
          rows.palette !== undefined && Object.hasOwn(rows.palette, e.tag) && rows.palette[e.tag] !== undefined
        const active = hasChoice ? rows.palette![e.tag] === e.id : e.enabled !== false
        if (!active) return []
      } else if (e.enabled === false) {
        omitted.push({
          category: "entry",
          id: e.id,
          ...(label && { label }),
          reason: "disabled",
          preview: e.text,
          source: sourceOf("pack", from, `entries.${e.id}`, {
            label,
            entryId: `${from}/${e.id}`,
            ...(!why && { resourceId: entryResourceId("pack", `${from}/${e.id}`) }),
            rawText: e.text,
          }),
        })
        return []
      }
      if (!why) {
        const { enabled: _enabled, ...rest } = e
        return [{ ...rest, id: `${from}/${e.id}`, from }]
      }
      const source = sourceOf("pack", from, `entries.${e.id}`, {
        ...(label && { label }),
        entryId: e.id,
        rawText: e.text,
      })
      dropped.push({ from, kind: "entry", id: e.id, why })
      omitted.push({
        category: "entry",
        id: e.id,
        ...(label && { label }),
        reason: "invalid",
        detail: why,
        preview: e.text,
        source,
      })
      return []
    }) ?? []
  const entrySources = Object.fromEntries(
    written.flatMap((e) => {
      const short = e.id.slice(e.from.length + 1)
      const label = e.title?.trim()
      return [
        [
          e.id,
          sourceOf("pack", e.from, `entries.${short}`, {
            ...(label && { label }),
            entryId: e.id,
            resourceId: entryResourceId("pack", e.id),
            rawText: e.text,
          }),
        ],
        ...(e.sections ?? []).map((s) => {
          const secLabel = s.title?.trim()
          return [
            `${e.id}#${s.id}`,
            sourceOf("pack", e.from, `entries.${short}.sections.${s.id}`, {
              ...(secLabel && { label: secLabel }),
              entryId: e.id,
              sectionId: s.id,
              resourceId: entryResourceId("pack", e.id, s.id),
              rawText: s.text,
            }),
          ] as const
        }),
      ]
    }),
  )
  const entries = written.map((e) => ({
    ...e,
    ...(e.title !== undefined && { title: expand(e.title, names) }),
    ...(e.summary !== undefined && { summary: expand(e.summary, names) }),
    ...(e.judge !== undefined && { judge: expand(e.judge, names) }),
    text: expand(e.text, names),
    ...(e.sections && {
      sections: e.sections.map((s) => ({
        ...s,
        ...(s.title !== undefined && { title: expand(s.title, names) }),
        text: expand(s.text, names),
      })),
    }),
  }))
  const allSnippets = pack?.snippets?.map((item) => ({ ...item, from: pack.id })) ?? []
  const quick = allSnippets.map((s) => ({
    ...s,
    text: expand(s.text, names),
    ...(s.after !== undefined && { after: expand(s.after, names) }),
  }))

  // every text that goes out, or that a client fills and sends: what a player may be asked to name
  const out = [
    profile,
    ...(card ? cardTextSlots(card, { includePersona: false }).map(([, text]) => text) : []),
    ...written.flatMap(entryTexts),
    ...raw.filter((t) => t.from !== "card").flatMap((t) => [t.text, t.judge ?? ""]),
    ...allSnippets.flatMap((s) => [s.text, s.after ?? ""]),
    ...(pack?.polish?.judges ?? []).filter((j) => j.enabled !== false).flatMap((j) => [j.label, j.judge]),
  ]
  const standing: Slotted[] = []
  const tailEntries: typeof frameEntries = []
  const place = (
    from: From,
    at: "head" | "tail" | undefined,
    id: string,
    text: string,
    label: string | undefined,
    source: SourceRef,
  ) => {
    if (!at || !text.trim()) return
    if (at === "tail") tailEntries.push({ item: { id, text, label, at, from }, source })
    else standing.push({ role: "system", text, label, source })
  }
  for (const raw of card?.lore ?? []) {
    const e = normalizeLore(raw)
    const source = sourceOf("card", "card", "lore." + e.id, {
      entryId: e.id,
      resourceId: entryResourceId("card", e.id),
      rawText: e.layers[0],
    })
    if (e.enabled === false) omitted.push({ category: "entry", id: e.id, reason: "disabled", source })
    else if (e.position)
      place("card", e.position, e.id, expand(e.layers[0], names), e.title && expand(e.title, names), source)
  }
  for (const e of entries) place(e.from, fixedPosition(e), e.id, e.text, e.title, entrySources[e.id])
  return {
    resolved: {
      standing,
      frame: frameEntries.map((x) => x.item),
      tail: tailEntries.map((x) => x.item),
      theaters: asked,
      ...(slot && { composerSlot: slot.id }),
      entries,
      ...packPolish(card?.lexicon ?? [], pack, names),
      snippets: quick,
      format: pack?.format?.map((item) => ({ ...item, from: pack.id })) ?? [],
      names,
      holes: unfilled(out.join("\n"), names),
      dropped,
    },
    omitted,
    sources: {
      frame: frameEntries.map((x) => x.source),
      tail: tailEntries.map((x) => x.source),
      entries: entrySources,
    },
  }
}

/** The one place a layer is merged. Pure; called once per request; never throws for a player's row. */
export const resolve = (card: Card, rows: Rows): Resolved => resolveWithTrace(card, rows).resolved

/** The effective catalogs in force for `card` and `rows` (first round: the card's own). */
export const catalogsOf = (card: Card, _rows: Rows = {}): readonly Catalog[] => card.catalogs ?? []

/** Standing context is assembled server-side; previews expose authored pack data. */
export const shown = (resolved: Resolved) => {
  const { standing: _standing, frame, ...view } = resolved
  return {
    ...view,
    frame: frame.map((item) =>
      item.from === "card" && item.persona ? { ...item, persona: { name: item.persona.name } } : item,
    ),
  }
}
