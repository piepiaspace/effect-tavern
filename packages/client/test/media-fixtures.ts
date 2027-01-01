// What the media suites share. Pure data: media-reactive.test.ts loads the app only after its `document` stands.
import { CardId, ProductId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { bundleAssetPaths, hashMediaTuple, mediaExtOf } from "@effect-tavern/runtime/src/media.ts"
import type { Catalog, Theater } from "@effect-tavern/runtime/src/theater.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { makeChoices, makeStoryRow } from "./fixtures.ts"

export const storyRow = (id: number, cardId: string): StoryRow =>
  makeStoryRow({ id: StoryId.make(id), card: CardId.make(cardId), turns: 1 })

/** A theater of the player's own making, under an id no code knows. */
export const customSketch: Theater = {
  id: ProductId.make("player_custom_sketch"),
  label: "玩家自定速写",
  trigger: "demand",
  on: true,
  text: "补画速写",
  inputPhase: "postState",
  schema: {
    type: "array",
    maxItems: 2,
    items: {
      type: "object",
      properties: {
        afterParagraph: { type: "integer", minimum: 1 },
        id: { type: "string", "x-catalog": "scenes" },
      },
      required: ["afterParagraph", "id"],
    },
  },
}

/** A card's bundle files as the server's view carries them (CardView.assets): each path at a pool URL. The stand-in
 *  hash is the path's (eight hashMediaTuple words), not the bytes': the client only ever reads the URL back. */
export const assetsOf = (catalogs: readonly Catalog[] | undefined): Record<string, string> =>
  Object.fromEntries(
    bundleAssetPaths(catalogs).map((path) => {
      const hex = Array.from({ length: 8 }, (_, i) =>
        hashMediaTuple(["asset", path, String(i)])
          .toString(16)
          .padStart(8, "0"),
      ).join("")
      return [path, `/__media/${hex}.${mediaExtOf(path)}`]
    }),
  )

/** The shelf's own fields on the media card's view (runtime test/cards/media.ts). */
export const mediaShelf = {
  local: { id: "local", name: "媒体测试卡", card: CardId.make("media") },
  origin: { via: "file" as const },
  pack: null,
  persona: null,
  choices: makeChoices(),
  own: { names: {}, theaters: [] },
}
