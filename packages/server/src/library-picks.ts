// Which rows a card is drawn under and which persona a story wears: the player's row on the card, the install's
// default pack and persona, a story's own picks over both. The rules read through `Picks` from one batched read
// (`fetchedPicks`, sqlite-view.ts `viewRows` or `pickRows`), the same rules either way.
import { hasCardPersona, type Card } from "@effect-tavern/runtime/src/card.ts"
import type { CardId, PackId, PersonaId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Layer, Local, Rows } from "@effect-tavern/runtime/src/layer.ts"
import { storyPersona, type Persona } from "@effect-tavern/runtime/src/library.ts"
import type { PipelinePolicy } from "@effect-tavern/runtime/src/plan.ts"
import type { Data } from "./data.ts"
import type { PickRows } from "./sqlite-view.ts"

/** What the pick rules read: the player's row on a card, the install's defaults, and the packs and personas by id. */
export interface Picks {
  local: () => Local | undefined
  defaultPack: () => PackId | null
  defaultPersona: () => PersonaId | null
  pack: (id: string) => Layer | undefined
  persona: (id: string) => Persona | undefined
}
export const fetchedPicks = (r: PickRows): Picks => ({
  local: () => r.local,
  defaultPack: () => r.defaults.pack,
  defaultPersona: () => r.defaults.persona,
  pack: (id) => r.packs.find((p) => p.id === id),
  persona: (id) => r.personas.find((p) => p.id === id),
})

export const picks = (data: Data) => {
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
    pick !== undefined ? { id: pick, yields: false } : { id: hasCardPersona(card) ? null : fallback(), yields: true }
  const rowsFrom = (
    p: Picks,
    persona: Rows["persona"],
    picked: PackId | null | undefined,
    local: Local | undefined,
  ): Rows => {
    const id = picked === undefined ? p.defaultPack() : picked
    return { pack: id === null ? undefined : p.pack(id), local, persona }
  }
  /** The player's rows on a card, as `resolve` takes them: read on every request, a session keeps none. */
  const rowsOf = (card: CardId, persona: Rows["persona"], picked?: PackId | null, picks?: Picks): Rows => {
    const p = picks ?? fetchedPicks(data.pickRows({ cardId: card, packId: picked }))
    return rowsFrom(p, persona, picked, p.local())
  }
  const resolveRows = (
    card: Card,
    cardId: CardId,
    story?: { persona: PersonaId | null; yields: boolean; pack?: PackId | null },
    picks?: Picks,
  ) => {
    const p = picks ?? fetchedPicks(data.pickRows({ cardId, packId: story?.pack, personaId: story?.persona }))
    const local = p.local()
    const on = story ? { id: story.persona, yields: story.yields } : personaFor(card, local?.persona, p.defaultPersona)
    const picked = personaOf(on.id, on.yields, p.persona)
    return { on, picked, rows: rowsFrom(p, picked, story?.pack, local) }
  }
  /** Per-session reader for `(rows, policy, mediaAgents)` cached against `data.configVersion()`: 0 SQL queries and
   *  identical `Rows` references while unchanged, immediate reload on any config/asset/story-meta write. */
  const storyRows = (cardId: CardId, storyId: StoryId) => {
    let cache:
      | {
          version: number
          rows: Rows
          policy: PipelinePolicy | undefined
          mediaAgents: readonly string[] | undefined
        }
      | undefined
    return () => {
      const version = data.configVersion()
      if (cache && cache.version === version) return cache
      const picked = data.pickRows({ cardId, storyId })
      const p = fetchedPicks(picked)
      const rows = rowsOf(
        cardId,
        personaOf(picked.story?.persona, picked.story?.yields, p.persona),
        picked.story?.pack,
        p,
      )
      cache = {
        version,
        rows,
        policy: picked.story?.policy ?? undefined,
        mediaAgents: picked.story?.mediaAgents ?? undefined,
      }
      return cache
    }
  }
  return { personaOf, personaFor, rowsOf, resolveRows, storyRows }
}
