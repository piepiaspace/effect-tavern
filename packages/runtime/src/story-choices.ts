// Story-level player choices (DP₁: Library -> Story -> Run).
// Master assets (Card, Pack) supply initial defaults; each story snapshots and owns its own choices independently.
import { Schema } from "effect"
import { hasCardPersona, type Card, type CardPersona } from "./card.ts"
import { HatId, type PackId, Pair, PersonaId, StoredHatId, StoredPackId, StoredPersonaId } from "./ids.ts"
import { Names, USER_NAME } from "./names.ts"
import { initialProductMode, productChoiceKey, ProductRunMode, type Theater } from "./theater.ts"

import { PALETTE_TAGS } from "./palette.ts"

type PaletteTag = (typeof PALETTE_TAGS)[number]

export const PersonaChoice = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("card") }),
  Schema.Struct({ kind: Schema.Literal("persona"), id: PersonaId }),
  Schema.Struct({ kind: Schema.Literal("none") }),
])
export type PersonaChoice = typeof PersonaChoice.Type

export const StoredPersonaChoice = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("card") }),
  Schema.Struct({ kind: Schema.Literal("persona"), id: StoredPersonaId }),
  Schema.Struct({ kind: Schema.Literal("none") }),
])
export type StoredPersonaChoice = typeof StoredPersonaChoice.Type

export const StoryPaletteChoices = Schema.Struct({
  perspective: Schema.optionalKey(Schema.NullOr(Schema.String)),
  echo: Schema.optionalKey(Schema.NullOr(Schema.String)),
  agency: Schema.optionalKey(Schema.NullOr(Schema.String)),
  length: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type StoryPaletteChoices = typeof StoryPaletteChoices.Type

export const StoryProductChoices = Schema.Record(Schema.String, ProductRunMode)
export type StoryProductChoices = typeof StoryProductChoices.Type

export const StoryNarratorChoice = Schema.Struct({
  model: Schema.optionalKey(Schema.NullOr(Pair)),
  hat: Schema.optionalKey(Schema.NullOr(HatId)),
})
export type StoryNarratorChoice = typeof StoryNarratorChoice.Type

export const StoredStoryNarratorChoice = Schema.Struct({
  model: Schema.optionalKey(Schema.NullOr(Pair)),
  hat: Schema.optionalKey(Schema.NullOr(StoredHatId)),
})
export type StoredStoryNarratorChoice = typeof StoredStoryNarratorChoice.Type

export const StoryChoices = Schema.Struct({
  pack: Schema.NullOr(StoredPackId),
  persona: StoredPersonaChoice,
  names: Names,
  palette: StoryPaletteChoices,
  products: StoryProductChoices,
  narrator: Schema.optionalKey(StoredStoryNarratorChoice),
})
export type StoryChoices = typeof StoryChoices.Type

export const StoryChoicesDraft = Schema.Struct({
  pack: Schema.optionalKey(Schema.NullOr(StoredPackId)),
  persona: Schema.optionalKey(StoredPersonaChoice),
  names: Schema.optionalKey(Names),
  palette: Schema.optionalKey(StoryPaletteChoices),
  products: Schema.optionalKey(StoryProductChoices),
  narrator: Schema.optionalKey(Schema.NullOr(StoredStoryNarratorChoice)),
})
export type StoryChoicesDraft = typeof StoryChoicesDraft.Type

/** Canonical narrator override: omit `model` when null/undefined (host default), keep `hat: null` (explicitly no hat). */
export const normalizeNarratorChoice = (
  narrator: StoryNarratorChoice | null | undefined,
): StoryNarratorChoice | undefined => {
  if (!narrator) return undefined
  const model = narrator.model ?? undefined
  const hat = narrator.hat
  if (model === undefined && hat === undefined) return undefined
  return { ...(model !== undefined && { model }), ...(hat !== undefined && { hat }) }
}

/** Snapshot a pack's initial default palette selections (`entry.enabled !== false` per present tag). */
export const initialPalette = (
  pack:
    | { readonly entries?: readonly { readonly id: string; readonly tag?: string; readonly enabled?: boolean }[] }
    | undefined,
): StoryPaletteChoices => {
  const out: { -readonly [K in PaletteTag]?: string | null } = {}
  const entries = pack?.entries ?? []
  for (const tag of PALETTE_TAGS) {
    const group = entries.filter((e) => e.tag === tag)
    if (!group.length) continue
    const active = group.find((e) => e.enabled !== false)
    out[tag] = active ? active.id : null
  }
  return out
}

/** Snapshot initial product run modes for a card and its selected pack, keyed as `${from}:${id}`. */
export const initialProducts = (
  card: { readonly theaters?: readonly Pick<Theater, "id" | "on" | "trigger">[] } | undefined,
  pack: { readonly id: string; readonly theaters?: readonly Theater[] } | undefined,
): StoryProductChoices => {
  const out: Record<string, ProductRunMode> = {}
  for (const t of card?.theaters ?? []) out[productChoiceKey("card", t.id)] = initialProductMode(t)
  if (pack) {
    for (const t of pack.theaters ?? []) out[productChoiceKey(pack.id, t.id)] = initialProductMode(t)
  }
  return out
}

/** Initial explicit persona choice for a new story of `card`. */
export const initialPersonaChoice = (
  card: { persona?: CardPersona } | undefined,
  defaultPersona: PersonaId | null,
): PersonaChoice =>
  card && hasCardPersona(card)
    ? { kind: "card" }
    : defaultPersona !== null
      ? { kind: "persona", id: defaultPersona }
      : { kind: "none" }

/** Strip the managed `user` key from story name bindings. */
export const cleanStoryNames = (names: Names | undefined): Names => {
  if (!names) return {}
  const { [USER_NAME]: _user, ...rest } = names
  return rest
}

/** Build a complete `StoryChoices` from install defaults and an optional pre-story draft. */
export const defaultStoryChoices = (
  card: Pick<Card, "persona" | "theaters"> | undefined,
  pack:
    | {
        readonly id: PackId
        readonly entries?: readonly { readonly id: string; readonly tag?: string; readonly enabled?: boolean }[]
        readonly theaters?: readonly Theater[]
      }
    | undefined,
  defaultPersona: PersonaId | null,
  draft?: StoryChoicesDraft,
): StoryChoices => {
  const narrator = normalizeNarratorChoice(draft?.narrator)
  const palette: StoryPaletteChoices = {
    ...initialPalette(pack),
    ...draft?.palette,
  }
  const products: StoryProductChoices = {
    ...initialProducts(card, pack),
    ...draft?.products,
  }
  return {
    pack: pack?.id ?? null,
    persona: draft?.persona ?? initialPersonaChoice(card, defaultPersona),
    names: cleanStoryNames(draft?.names),
    palette,
    products,
    ...(narrator && { narrator }),
  }
}

/** Whether a product choice is on one of the card's own outputs: a change of pack leaves those as they were set. */
export const isCardChoice = (key: string): boolean => key.startsWith(productChoiceKey("card", ""))

/** `choices` with a change made to them. The palette and the outputs change key by key; names and the narrator are
 *  replaced whole. Another pack (`pack`, the one the change names) starts on its own palette and outputs, beside the
 *  card's outputs as they were set. */
export const changeChoices = (
  choices: StoryChoices,
  change: StoryChoicesDraft,
  card: Parameters<typeof initialProducts>[0],
  pack: (Parameters<typeof initialPalette>[0] & Parameters<typeof initialProducts>[1]) | undefined,
): StoryChoices => {
  const moved = change.pack !== undefined && change.pack !== choices.pack
  const narrator = change.narrator === undefined ? choices.narrator : normalizeNarratorChoice(change.narrator)
  const products = moved
    ? {
        ...initialProducts(card, undefined),
        ...Object.fromEntries(Object.entries(choices.products).filter(([key]) => isCardChoice(key))),
        ...initialProducts(undefined, pack),
      }
    : choices.products
  return {
    pack: change.pack === undefined ? choices.pack : change.pack,
    persona: change.persona ?? choices.persona,
    names: change.names === undefined ? choices.names : cleanStoryNames(change.names),
    palette: { ...(moved ? initialPalette(pack) : choices.palette), ...change.palette },
    products: { ...products, ...change.products },
    ...(narrator && { narrator }),
  }
}
