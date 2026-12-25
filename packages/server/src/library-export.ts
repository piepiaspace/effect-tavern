import { turnNoteHashes } from "@effect-tavern/runtime/src/context-engine/notes.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { attachmentHashes } from "@effect-tavern/runtime/src/prompt-input.ts"
import { cardView, type Turn } from "@effect-tavern/runtime/src/session.ts"
import type { Data } from "./data.ts"
import type { Exported } from "./export.ts"
import type { picks } from "./library-picks.ts"
import type { shelf } from "./shelf.ts"

/** One story whole for export.ts: its row, the card it is of (and its theaters, to name the 小剧场), its log tree and the
 *  bodies that names; none when there is no story. A card gone from the shelf exports the prose alone. */
export const exporter =
  ({
    data,
    cards,
    rowsOf,
  }: {
    data: Data
    cards: Pick<ReturnType<typeof shelf>, "prepared">
    rowsOf: ReturnType<typeof picks>["rowsOf"]
  }) =>
  (id: StoryId): Exported | undefined => {
    const story = data.stories.list(undefined, id)[0]
    if (!story) return undefined
    const found = data.cards.row(story.card)
    const snapshot = data.store<Turn>(id).read()!
    const noteHashes = snapshot.nodes.flatMap(turnNoteHashes)
    const attachmentHashesAll = snapshot.nodes.flatMap((t) => attachmentHashes(t.input))
    const blobs = data.stories.blobs(id, [...noteHashes, ...attachmentHashesAll])
    return {
      card: found ?? { id: story.card, title: story.card },
      story,
      snapshot,
      notes: new Map([...blobs].filter(([hash]) => noteHashes.includes(hash))),
      attachments: new Map([...blobs].filter(([hash]) => attachmentHashesAll.includes(hash))),
      theaters: found
        ? cardView(cards.prepared(story.card), rowsOf(story.card, undefined, story.pack)).layer.theaters
        : [],
    }
  }
