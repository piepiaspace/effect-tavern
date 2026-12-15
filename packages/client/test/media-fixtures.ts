// What the media suites share. Pure data: media-reactive.test.ts loads the app only after its `document` stands.
import { CardId, ProductId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Theater } from "@effect-tavern/runtime/src/theater.ts"
import type { StoryRow } from "../src/store.ts"

export const storyRow = (id: number, cardId: string): StoryRow => ({
  id: StoryId.make(id),
  card: CardId.make(cardId),
  busy: null,
  title: null,
  starred: false,
  dreaming: null,
  pack: null,
  persona: null,
  updated: 1,
  turns: 1,
  last: null,
})

/** A theater of the player's own making, under an id no code knows. */
export const customSketch: Theater = {
  id: ProductId.make("player_custom_sketch"),
  label: "玩家自定速写",
  trigger: "demand",
  on: true,
  text: "补画速写",
  schema: {
    type: "array",
    maxItems: 2,
    items: {
      type: "object",
      properties: {
        afterParagraph: { type: "integer", minimum: 1 },
        id: { type: "string", "x-catalog": "crossings" },
      },
      required: ["afterParagraph", "id"],
    },
  },
}

/** The shelf's own fields on the ferry card's view. */
export const ferryShelf = {
  local: { id: "local", name: "渡口", card: CardId.make("ferry") },
  origin: { via: "file" as const },
  pack: null,
  persona: null,
  personaChoice: "follow" as const,
  follows: null,
}
