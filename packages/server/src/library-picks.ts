// Which rows a card is drawn under and which persona a story wears: the player's row on the card, the install's
// default pack and persona, a story's own picks over both. The rules read through `Picks`: from the tables one read at
// a time (`tablePicks`), or from one view read's candidates (`fetchedPicks`, sqlite-view.ts), the same rules either
// way.
import { hasCardPersona, type Card } from "@effect-tavern/runtime/src/card.ts"
import type { CardId, PackId, PersonaId } from "@effect-tavern/runtime/src/ids.ts"
import type { Layer, Local, Rows } from "@effect-tavern/runtime/src/layer.ts"
import { storyPersona, type Persona } from "@effect-tavern/runtime/src/library.ts"
import type { Data } from "./data.ts"
import type { ViewRows } from "./sqlite-view.ts"

/** What the pick rules read: the player's row on a card, the install's defaults, and the packs and personas by id. */
export interface Picks {
  local: () => Local | undefined
  defaultPack: () => PackId | null
  defaultPersona: () => PersonaId | null
  pack: (id: string) => Layer | undefined
  persona: (id: string) => Persona | undefined
}
export const fetchedPicks = (r: ViewRows): Picks => ({
  local: () => r.local,
  defaultPack: () => r.defaults.pack,
  defaultPersona: () => r.defaults.persona,
  pack: (id) => r.packs.find((p) => p.id === id),
  persona: (id) => r.personas.find((p) => p.id === id),
})

export const picks = (data: Data) => {
  const tablePicks = (card: CardId): Picks => ({
    local: () => data.locals.get(card),
    defaultPack: () => data.packs.default(),
    defaultPersona: () => data.personas.fallback(),
    pack: (id) => data.packs.get(id),
    persona: (id) => data.personas.get(id),
  })
  const personaOf = (
    id: string | null | undefined,
    yields = false,
    find: Picks["persona"] = (id) => data.personas.get(id),
  ) => storyPersona(id, yields, find)
  /** New stories copy the card's explicit pick, or snapshot the default persona. */
  const personaFor = (
    card: Card,
    pick: PersonaId | null | undefined,
    fallback: Picks["defaultPersona"] = () => data.personas.fallback(),
  ): { id: PersonaId | null; yields: boolean } =>
    pick !== undefined
      ? { id: pick, yields: false }
      : { id: hasCardPersona(card) || card.hasPlayerCharacter === false ? null : fallback(), yields: true }
  /** The player's rows on a card, as `resolve` takes them: read on every request, a session keeps none. */
  const rowsOf = (
    card: CardId,
    persona: Rows["persona"],
    picked?: PackId | null,
    picks: Picks = tablePicks(card),
  ): Rows => {
    const local = picks.local()
    const id = picked === undefined ? (local?.pack === undefined ? picks.defaultPack() : local.pack) : picked
    return { pack: id === null ? undefined : picks.pack(id), local, persona }
  }
  const resolveRows = (
    card: Card,
    cardId: CardId,
    story?: { persona: PersonaId | null; yields: boolean; pack?: PackId | null },
    picks: Picks = tablePicks(cardId),
  ) => {
    const on = story
      ? { id: story.persona, yields: story.yields }
      : personaFor(card, picks.local()?.persona, picks.defaultPersona)
    const picked = personaOf(on.id, on.yields, picks.persona)
    return { on, picked, rows: rowsOf(cardId, picked, story?.pack, picks) }
  }
  return { tablePicks, personaOf, personaFor, rowsOf, resolveRows }
}
