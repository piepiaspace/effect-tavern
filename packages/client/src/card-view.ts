// The open card as the client draws it (GET /card, GET /cards/<id>): `card`, the view the active tab's page reads, and
// `storyCard`, the open story's card as the reader draws it, held while another card's page is browsed over the
// reader. A story's view also carries the plan a line at its head would run and the window it would read (runtime
// library.ts `CardView.plan`, `CardView.window`).
import type { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { CardView, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { createMemo, createProjection, markRaw } from "solid-js"
import * as Atom from "./atom.ts"
import { stories } from "./library.ts"

/** What the client draws the card by (GET /card): read once at open, before anything subscribes, hence keepAlive. */
export const card = Atom.make<CardView | null>(null).pipe(Atom.keepAlive)
type Library = { readonly current: StoryId | null; readonly stories: readonly StoryRow[] } | null
/** The card the open story plays: none with no story open. */
const activeStoryCard = (lib: Library = stories()): CardId | undefined =>
  lib?.current == null ? undefined : lib.stories.find((s) => s.id === lib.current)?.card
export const activeStoryMatchesCard = (cardId: string | null | undefined, lib: Library = stories()): boolean =>
  !!cardId && activeStoryCard(lib) === cardId
/** The open story's card as the reader draws it: `card` while it is that card, and the last such view while `card` is
 *  another one (a shelf card's page browsed over the reader), so the covered reader neither misreads the other card
 *  nor re-runs; none once the story plays another card or none is open. A keyed store: a refreshed card view lands
 *  as the leaves that changed (rows matched by `id`, a rule field by `path`), so a reader re-runs only for what it
 *  read, and a row keeps its identity for as long as its key. */
export const storyCard = Atom.inRoot(() => {
  // the story's card id, by value: the listing is a new object on every stage of a turn (`running`) and every read
  const own = createMemo(() => activeStoryCard(), { name: "storyCardId" })
  // the view drawn, by reference: a run that holds the same one (another card in `card`, the story's id settled
  // again) returns nothing and so reconciles nothing; only a new view is diffed into the store
  let held: CardView | null = null
  return createProjection<{ current: CardView | null }>(
    () => {
      const view = card()
      const id = own()
      const next = view && view.id === id ? view : held?.id === id ? held : null
      if (next === held) return
      held = next
      // Immutable inputs (the compiler's state spec, the files' URL map, the plan, the window) land whole: no read
      // subscribes to every key, and the plan goes to a view's frame as it is (frontend/snapshot.ts)
      const [state, assets, plan, window] = [next?.state, next?.assets, next?.plan, next?.window]
      return {
        current: next && {
          ...next,
          state: state && markRaw(state),
          assets: assets && markRaw(assets),
          plan: plan && markRaw(plan),
          window: window && markRaw(window),
        },
      }
    },
    { current: null },
    { key: (x: { id?: string; path?: string }) => x?.id ?? x?.path, name: "storyCard" },
  )
})
