// Where a story is entered. One with a turn, or one on its way, is read; an empty one is read too when its reader has
// something of its own to open with: the card's stage or stream, mounted before any turn, or, on a card with no opening
// to pick, the box its first line is written in. Only an empty story of a card with openings is entered by its card's
// page, where one is picked.
import { eligibleEmptyViews } from "@effect-tavern/runtime/src/frontend/project.ts"
import { effectiveSurface, mountsOnEmpty, type ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { registry } from "../atom.ts"
import { card, storyCard } from "../card-view.ts"
import { stories } from "../library.ts"
import { draft, emptyStory, log } from "../turn-state.ts"

/** The open story's page as it is entered: its reader, or its card's page to pick an opening on. */
export const entryOf = (): "reader" | "card" => {
  if (registry.get(log).nodes.size || registry.get(draft)) return "reader"
  const lib = registry.get(stories)
  const own = lib?.stories.find((s) => s.id === lib.current)?.card
  const shown = registry.get(card)
  const view: CardView | null = shown?.id === own ? shown : storyCard.current
  if (!view) return "card"
  if (!view.greetings.length) return "reader"
  const at = registry.get(emptyStory)
  return (["stage", "stream"] as const).some((surface) => eligibleEmptyViews(view.views, surface, at).length)
    ? "reader"
    : "card"
}

/** The view that opens the card's stories itself, when the card has no opening of its own. */
export const openingView = (view: CardView | null | undefined): ViewSpec | undefined =>
  view?.greetings.length
    ? undefined
    : view?.views?.find((v) => mountsOnEmpty(v) && ["stage", "stream"].includes(effectiveSurface(v)))
