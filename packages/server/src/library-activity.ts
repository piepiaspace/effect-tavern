// What a story is doing, as its listing says it: its turn's own words (runtime story-turn.ts), and where the background's
// writes have got, which a story nobody has open says too.
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Activity } from "@effect-tavern/runtime/src/library.ts"
import type { Turn } from "@effect-tavern/runtime/src/story-turn.ts"
import type { revisionClocks } from "./revisions.ts"

export const activities =
  (turnOf: (id: StoryId) => Turn | undefined, clocks: ReturnType<typeof revisionClocks>) =>
  (id: StoryId): Activity =>
    turnOf(id)?.activity ?? { busy: null, contentRevision: clocks.of(id).content.now() }
