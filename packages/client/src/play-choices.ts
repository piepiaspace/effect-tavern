// What the player has chosen to play on: a story's own choices (persona, writing pack, palette, outputs, narrator), or,
// on a card with no story to show, the draft its next story starts from. `play` is the one place both are read, by the
// play sheet, the persona picker, the sidebar's tiles, the palette and the card's page, and `choose` the one place they
// are written: to the story on the server, or to the draft, which lives in memory until Begin sends it. Neither ever
// writes the narrator role, a pack or a card: those only say what a new story starts with.
import { settingsOf, roleOf, NARRATOR } from "./agents.ts"
import type { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { personaName } from "@effect-tavern/runtime/src/card.ts"
import {
  changeChoices,
  isCardChoice,
  type Layer,
  namesOf,
  normalizeNarratorChoice,
  type StoryChoices,
  type StoryChoicesDraft,
  type StoryNarratorChoice,
  theatersInPlay,
} from "@effect-tavern/runtime/src/layer.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { type Names, USER_NAME } from "@effect-tavern/runtime/src/names.ts"
import { sameValue } from "@effect-tavern/runtime/src/same.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { card } from "./card-view.ts"
import { t } from "./i18n.ts"
import { agents, hats, packs, personas, providers, stories } from "./library.ts"
import { stalePair } from "./pairs.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { notify } from "./toast.ts"
import { cardAlone, patchStory, stage } from "./wire.ts"

/** Each card's draft: only what the player changed, over what a new story of it would start with. */
const drafts = Atom.make<Readonly<Record<CardId, StoryChoicesDraft>>>({}).pipe(Atom.keepAlive)
/** Changes on their way to a story, in the order they were made: shown at once, gone once answered. */
const unsaved = Atom.make<Readonly<Record<StoryId, readonly StoryChoicesDraft[]>>>({}).pipe(Atom.keepAlive)

/** A draft without what has since left the library: the server refuses a story naming any of it. */
const live = Atom.make((get) => {
  const [packIds, people, templates] = [get(packs), get(personas), get(hats)].map(
    (rows) => new Set<string>(rows.map((r) => r.id)),
  )
  const connections = get(providers)
  return ({ pack, palette, products, persona, narrator, ...rest }: StoryChoicesDraft): StoryChoicesDraft => {
    const gone = pack != null && !packIds.has(pack)
    const outputs =
      gone && products ? Object.fromEntries(Object.entries(products).filter(([key]) => isCardChoice(key))) : products
    const teller = narrator && {
      ...(stalePair(connections, narrator.model ?? undefined)?.reason !== "removed" && { model: narrator.model }),
      ...((!narrator.hat || templates.has(narrator.hat)) && { hat: narrator.hat }),
    }
    return {
      ...rest,
      ...(!gone && pack !== undefined && { pack }),
      ...(!gone && palette && { palette }),
      ...(outputs && { products: outputs }),
      ...(persona && (persona.kind !== "persona" || people.has(persona.id)) && { persona }),
      ...(teller && { narrator: normalizeNarratorChoice(teller) ?? null }),
    }
  }
})
const draftIn = (get: <A>(a: Atom.Atom<A>) => A, id: CardId | null): StoryChoicesDraft | undefined => {
  const draft = id === null ? undefined : get(drafts)[id]
  return draft && get(live)(draft)
}
/** What a new story of the card would be asked for: absent while nothing was changed. */
export const draftOf = (id: CardId | null): StoryChoicesDraft | undefined => draftIn((a) => a(), id)
export const dropDraft = (id: CardId): void =>
  registry.update(drafts, (all) => {
    const { [id]: _begun, ...rest } = all
    return rest
  })

/** What the active tab plays: its own story, or its card where there is no story to show (wire.ts `cardAlone`). */
const target = Atom.make(
  (get) => {
    const tab = activeOf(get(tabs))
    if (tab.card === null) return null
    const own = get(stories)?.stories.some((s) => s.id === tab.story && s.card === tab.card) && !cardAlone(tab, get)
    return { card: tab.card, story: own ? tab.story : null }
  },
  { equals: sameValue },
)

export interface Play {
  readonly card: CardId
  /** The story the choices are of; null: the card's next one, which Begin makes. */
  readonly story: StoryId | null
  readonly choices: StoryChoices
  readonly pack: Layer | undefined
}
const viewOf = (get: <A>(a: Atom.Atom<A>) => A): CardView | null => {
  const at = get(target)
  const view = get(card)
  return at && view?.id === at.card ? view : null
}
export const play = Atom.make(
  (get): Play | null => {
    const at = get(target)
    const view = viewOf(get)
    if (!at || !view) return null
    const library = get(packs)
    const row = at.story === null ? undefined : get(stories)?.stories.find((s) => s.id === at.story)
    const draft = draftIn(get, at.card)
    const changes = at.story === null ? (draft ? [draft] : []) : (get(unsaved)[at.story] ?? [])
    const choices = changes.reduce<StoryChoices>(
      (now, change) =>
        changeChoices(
          now,
          change,
          view.own,
          library.find((p) => p.id === change.pack),
        ),
      row?.choices ?? view.choices,
    )
    return { ...at, choices, pack: library.find((p) => p.id === choices.pack) }
  },
  { equals: sameValue },
).pipe(Atom.keepAlive)

/** The outputs in play, each in the mode it is set to. */
export const outputs = Atom.make(
  (get) => {
    const now = get(play)
    const view = viewOf(get)
    if (!now || !view) return []
    return theatersInPlay<CardView["own"]["theaters"][number]>(
      { theaters: view.own.theaters, views: view.views },
      now.pack,
      now.choices.products,
      now.story !== null,
    ).theaters
  },
  { equals: sameValue },
)
/** The names in force under the choices, `user` the persona's. */
export const namesInPlay = Atom.make(
  (get): Names => {
    const now = get(play)
    const own = viewOf(get)?.own.names ?? {}
    const { [USER_NAME]: ofCard, ...rest } = own
    if (!now) return own
    const { persona, names } = now.choices
    const user =
      persona.kind === "card"
        ? ofCard
        : persona.kind === "persona"
          ? personaName(get(personas).find((p) => p.id === persona.id))
          : undefined
    return { ...namesOf(rest, now.pack?.names, names), ...(user && { [USER_NAME]: user }) }
  },
  { equals: sameValue },
)
/** What the narrator runs on here: the story's own pick, else the role's. */
export const narration = Atom.make(
  (get) => {
    const host = settingsOf(roleOf(get(agents), NARRATOR), "narrate")
    const own = get(play)?.choices.narrator ?? {}
    return {
      own,
      host,
      model: own.model ?? host.model,
      hat: own.hat === undefined ? host.hat : (own.hat ?? undefined),
    }
  },
  { equals: sameValue },
)

/** Applies `change` to a card's draft through `changeChoices` so draft and story choices share one semantic reducer. */
const applyDraft = (
  draft: StoryChoicesDraft,
  change: StoryChoicesDraft,
  now: StoryChoices,
  own: CardView["own"],
  library: readonly Layer[],
): StoryChoicesDraft => {
  const nextPack = change.pack === undefined ? undefined : library.find((p) => p.id === change.pack)
  const next = changeChoices(now, change, own, nextPack)
  const moved = next.pack !== now.pack
  const pinnedPack =
    draft.pack !== undefined ||
    change.pack !== undefined ||
    change.palette !== undefined ||
    Object.keys(change.products ?? {}).some((key) => !isCardChoice(key))
  const paletteKeys = new Set([
    ...(moved ? [] : Object.keys(draft.palette ?? {})),
    ...Object.keys(change.palette ?? {}),
  ])
  const palette = Object.fromEntries(
    [...paletteKeys]
      .filter((key) => Object.hasOwn(next.palette, key))
      .map((key) => [key, next.palette[key as keyof StoryChoices["palette"]]]),
  )
  const productKeys = new Set([
    ...Object.keys(draft.products ?? {}).filter((key) => !moved || isCardChoice(key)),
    ...Object.keys(change.products ?? {}),
  ])
  const products = Object.fromEntries(
    [...productKeys].filter((key) => Object.hasOwn(next.products, key)).map((key) => [key, next.products[key]]),
  )
  return {
    ...(pinnedPack && { pack: next.pack }),
    ...((draft.persona !== undefined || change.persona !== undefined) && { persona: next.persona }),
    ...((draft.names !== undefined || change.names !== undefined) && { names: next.names }),
    ...(Object.keys(palette).length && { palette }),
    ...(Object.keys(products).length && { products }),
    ...((draft.narrator !== undefined || change.narrator !== undefined) && { narrator: next.narrator ?? null }),
  }
}
/** Changes what is played: this story, or this card's next one, and nothing else. */
export const choose = async (change: StoryChoicesDraft): Promise<void> => {
  const now = registry.get(play)
  const view = registry.get(card)
  if (!now || !view || view.id !== now.card) return
  const { story } = now
  if (story === null) {
    const next = applyDraft(draftIn(registry.get, now.card) ?? {}, change, now.choices, view.own, registry.get(packs))
    return registry.update(drafts, (all) => ({ ...all, [now.card]: next }))
  }
  registry.update(unsaved, (all) => ({ ...all, [story]: [...(all[story] ?? []), change] }))
  const answered = () =>
    registry.update(unsaved, (all) => ({ ...all, [story]: (all[story] ?? []).filter((c) => c !== change) }))
  await stage.wrote(patchStory(story, change).finally(answered)).catch(() => notify.error(t("common.saveFailed")))
}
/** The narrator's model or template, here alone; undefined follows the role again. */
export const chooseNarrator = (change: {
  readonly [K in keyof StoryNarratorChoice]: StoryNarratorChoice[K] | undefined
}): Promise<void> => {
  const own = registry.get(live)({ narrator: registry.get(narration).own }).narrator ?? {}
  const next = { ...own, ...change }
  const { model, hat } = next
  return choose({
    narrator:
      normalizeNarratorChoice({ ...(model !== undefined && { model }), ...(hat !== undefined && { hat }) }) ?? null,
  })
}
