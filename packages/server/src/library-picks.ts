// Which rows a card or story is drawn under: the install's defaults, a pre-story draft, or a story's persisted choices.
// The rules read through `Picks` from one batched read (`fetchedPicks`, sqlite-view.ts `viewRows` or `pickRows`).
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { CardId, PackId, PersonaId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import {
  defaultStoryChoices,
  type Layer,
  type Rows,
  type StoryChoices,
  type StoryChoicesDraft,
} from "@effect-tavern/runtime/src/layer.ts"
import type { Persona } from "@effect-tavern/runtime/src/library.ts"
import type { Data } from "./data.ts"
import type { PickRows, StoryHead } from "./sqlite-view.ts"

/** What the pick rules read: the install's defaults, and the packs and personas by id. */
export interface Picks {
  defaultPack: () => PackId | null
  defaultPersona: () => PersonaId | null
  pack: (id: string) => Layer | undefined
  persona: (id: string) => Persona | undefined
}
export const fetchedPicks = (r: PickRows): Picks => ({
  defaultPack: () => r.defaults.pack,
  defaultPersona: () => r.defaults.persona,
  pack: (id) => r.packs.find((p) => p.id === id),
  persona: (id) => r.personas.find((p) => p.id === id),
})

export const picks = (data: Data) => {
  const rowsFromChoices = (choices: StoryChoices, p: Picks, persistedProducts: boolean) => {
    const pack = choices.pack === null ? undefined : p.pack(choices.pack)
    const persona = choices.persona.kind === "persona" ? p.persona(choices.persona.id) : undefined
    const rows: Rows = {
      pack,
      personaChoice: choices.persona,
      persona,
      names: choices.names,
      palette: choices.palette,
      products: choices.products,
      persistedProducts,
    }
    return { choices, pack, persona, rows }
  }

  /** Resolve a card under either a persisted story's choices or an optional pre-story draft (falling back to install defaults). */
  const resolveRows = (
    card: Card,
    cardId: CardId,
    target?: StoryHead | { readonly draft?: StoryChoicesDraft },
    picks?: Picks,
  ) => {
    const isStory = target !== undefined && "choices" in target
    if (isStory) {
      const c = target.choices
      const p =
        picks ??
        fetchedPicks(
          data.pickRows({
            cardId,
            packId: c.pack,
            personaId: c.persona.kind === "persona" ? c.persona.id : null,
          }),
        )
      return rowsFromChoices(c, p, true)
    }
    const draft = target?.draft
    const p =
      picks ??
      fetchedPicks(
        data.pickRows({
          cardId,
          packId: draft?.pack ?? undefined,
          personaId: draft?.persona?.kind === "persona" ? draft.persona.id : undefined,
        }),
      )
    const packId = draft?.pack !== undefined ? draft.pack : p.defaultPack()
    const pack = packId === null ? undefined : p.pack(packId)
    const choices = defaultStoryChoices(card, pack, p.defaultPersona(), draft)
    return rowsFromChoices(choices, p, false)
  }

  /** Per-session reader for `(rows, choices)` cached against `data.configVersion()`: 0 SQL queries and
   *  identical `Rows` references while unchanged, immediate reload on any config/asset/story-meta write. */
  const storyRows = (cardId: CardId, storyId: StoryId) => {
    let cache: { version: number; rows: Rows; choices: StoryChoices } | undefined
    return () => {
      const version = data.configVersion()
      if (cache && cache.version === version) return cache
      const picked = data.pickRows({ cardId, storyId })
      const p = fetchedPicks(picked)
      const choices: StoryChoices = picked.story?.choices ?? {
        pack: null,
        persona: { kind: "none" },
        names: {},
        palette: {},
        products: {},
      }
      const { rows } = rowsFromChoices(choices, p, true)
      cache = { version, rows, choices }
      return cache
    }
  }

  return { rowsFromChoices, resolveRows, storyRows }
}
