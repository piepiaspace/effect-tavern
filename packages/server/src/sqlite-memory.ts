// A story's memory as a MemoryStorePort (runtime capabilities/memory-store.ts): the branch, notes and bodies read from
// its rows, a note delta written as the anchor node's amendment with its bodies, in the store's one write
// (sqlite-stories.ts `store`). For a story no session holds: a live session keeps its log in memory and writes it whole.
import { logMemoryStore, type MemoryStorePort } from "@effect-tavern/runtime/src/capabilities/memory-store.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Turn } from "@effect-tavern/runtime/src/session.ts"
import type { Data } from "./data.ts"

export const sqliteMemoryStore = (data: Data, story: StoryId): MemoryStorePort =>
  logMemoryStore(data.store<Turn>(story), data.evidence(story))
