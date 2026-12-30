// What a story is doing, as its listing says it: its turn's own words (runtime story-turn.ts), a companion's failed run in
// the host's, and where the background's writes have got, which a story nobody has open says too.
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Activity, MediaFailure } from "@effect-tavern/runtime/src/library.ts"
import type { FailedMaking } from "@effect-tavern/runtime/src/story-making.ts"
import type { Turn } from "@effect-tavern/runtime/src/story-turn.ts"
import type { Data } from "./data.ts"
import { diagnose, publicFailure } from "./failure.ts"
import type { revisionClocks } from "./revisions.ts"

export const activities = (
  data: Data,
  turnOf: (id: StoryId) => Turn | undefined,
  clocks: ReturnType<typeof revisionClocks>,
) => {
  // a listing is polled, and finding the call reads the node's whole trace: each failure is worded once
  const worded = new WeakMap<FailedMaking, MediaFailure>()
  const word = (story: StoryId, failed: FailedMaking): MediaFailure => {
    const had = worded.get(failed)
    if (had) return had
    const { began, cause, ...about } = failed
    const filed = data.calls(story).failed(failed.node, failed.agent)
    const next: MediaFailure = {
      ...about,
      failure: publicFailure(diagnose(cause)),
      ...(filed && (filed.call.at ?? 0) >= began && { callSeq: filed.seq }),
    }
    worded.set(failed, next)
    return next
  }
  return (id: StoryId): Activity => {
    const turn = turnOf(id)
    if (!turn) return { busy: null, contentRevision: clocks.of(id).content.now() }
    const failed = turn.failedMedia
    return { ...turn.activity, ...(failed.length && { mediaFailures: failed.map((f) => word(id, f)) }) }
  }
}
