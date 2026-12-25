import type { StorageReclaimPayload, StorageReclaimResult } from "@effect-tavern/runtime/src/api.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Data } from "./data.ts"

/** `pinned`: the conversations at work, left alone. `reopen`: one written under its session, read again from its rows. */
export const storageLibrary = ({
  data,
  pinned,
  reopen,
}: {
  data: Data
  pinned: () => readonly StoryId[]
  reopen: (id: StoryId) => void
}) => ({
  stats: data.storage.stats,
  /** Old large attachments off their lines when asked, then the free pages off the file. The sessions of what was
   *  written go first: a compaction that fails leaves none holding what is gone. */
  reclaim: ({ stripAttachmentsOlderThanDays: days }: StorageReclaimPayload = {}): StorageReclaimResult => {
    const before = data.storage.stats().dbBytes
    const { stripped, stories } =
      days === undefined ? { stripped: 0, stories: [] } : data.storage.strip({ days, skip: pinned() })
    for (const id of stories) reopen(id)
    data.storage.compact()
    const stats = data.storage.stats()
    return { strippedAttachments: stripped, reclaimedBytes: Math.max(0, before - stats.dbBytes), stats }
  },
})
