// How far back a story is read from a turn: two views of the one path, cut where a passage closed the story behind it
// (card.ts `Boundary`). The state is no part of either: it folds over the whole path (turn-fold.ts).
import type { Boundary } from "./card.ts"
import type { Turn } from "./journal.ts"

/** The path's last passage boundary of either kind: where the transcript starts. */
export const boundaryIndex = (path: readonly Turn[]) =>
  Math.max(
    0,
    path.findLastIndex((t) => t.boundary !== undefined),
  )

/** The turns of the chapter `path` ends in: what is read word for word unasked (the recent transcript, `window` lore,
 *  motifs, recall's scene), and all a theater may read. `opens`: the boundary of the turn being written after `path`,
 *  not on it yet; a chapter it opens has no turn so far. */
export const transcriptEpoch = (path: readonly Turn[], opens?: Boundary): readonly Turn[] =>
  opens === undefined ? path.slice(boundaryIndex(path)) : []

/** The turns the story still remembers at the end of `path`, since its last `reset`: every model's reach into the past
 *  (the notes, history probes, state diffs, a dream's slice) ends here. A chapter does not cut it. `opens` as above: a
 *  turn that opens on a reset remembers none of `path`. */
export const memoryEpoch = (path: readonly Turn[], opens?: Boundary): readonly Turn[] =>
  opens === "reset"
    ? []
    : path.slice(
        Math.max(
          0,
          path.findLastIndex((t) => t.boundary === "reset"),
        ),
      )
