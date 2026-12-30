import { Schema } from "effect"
import type { NodeId } from "./ids.ts"
// A story's revision (#348 FR-10 ③): one token that moves on every change a reader could have painted from (the head
// moved, a node written or amended in place, a node's notes, the story's policy) and on nothing else (a
// trace filed beside a node, the background's own work: motifs, a dream, a companion's picture, which changes nothing a
// player decides on). Every write may name the
// revision it was decided on (session-command.ts `expectedRevision`); one that names any other is refused before
// anything runs, with the revision the story stands at now. The holder owns the clock: an in-memory one per story, and
// a fresh epoch each process, so a revision read before a restart never equals one read after it.
//
// Why no model of the gate: the check and the claim are one synchronous step on a single holder (server turn.ts
// `start` reads the revision and takes the story before it yields), so a write that passes it runs alone, a second
// one is Busy while it runs and stale once it has landed; two docks are two such writes.

/** Opaque: equal tokens, the same story as a reader paints it. A caller compares them with === and nothing else. */
export const Revision = Schema.String.check(Schema.isMinLength(1))
export type Revision = typeof Revision.Type

export interface RevisionClock {
  /** The revision as the story stands. */
  readonly now: () => Revision
  /** The story moved: the next revision, the current one from now. */
  readonly tick: () => Revision
  /** Nodes were written by the background's own work: the revision stands, and the timeline reads otherwise. */
  readonly touch: (nodes?: readonly NodeId[]) => void
  /** Those writes, counted: what a reader that holds the timeline reads again without a command having moved it. */
  readonly content: {
    /** Moves with every `touch` and never back, a restart included: it opens at the time the clock did, in ms. */
    readonly now: () => number
    /** The nodes written since `at`; undefined when `at` is from before this clock or no time at all: whoever asks reads them all. */
    readonly since: (at: number) => readonly NodeId[] | undefined
  }
  /** What a stored copy of the timeline is good for (its ETag): moves with the revision and with every `touch`. */
  readonly tag: () => string
}

/** A story's clock. `epoch` names this holder's run of it; one clock per story, kept across the story's sessions. */
export const revisionClock = (epoch: string = crypto.randomUUID().slice(0, 8)): RevisionClock => {
  let n = 0
  const opened = Date.now()
  let touched = opened
  const written = new Map<NodeId, number>()
  return {
    now: () => `${epoch}.${n}`,
    tick: () => `${epoch}.${++n}`,
    touch: (nodes = []) => {
      touched++
      for (const id of nodes) written.set(id, touched)
    },
    content: {
      now: () => touched,
      since: (at) => (at >= opened ? [...written].flatMap(([id, when]) => (when > at ? [id] : [])) : undefined),
    },
    tag: () => `${epoch}.${n}.${touched}`,
  }
}

/** A write decided on a revision the story has moved past: nothing ran. `revision` is where it stands now. */
export class StaleRevision extends Schema.TaggedError<StaleRevision>()("tavern/StaleRevision", { revision: Revision }) {
  readonly code = "stale-revision" as const
  override get message() {
    return `the story has moved on since this was decided (it stands at ${this.revision})`
  }
}

/** The gate, before anything runs: a write that names a revision is refused unless it is the current one. */
export const checkRevision = (current: Revision, expected: Revision | undefined): void => {
  if (expected !== undefined && expected !== current) throw new StaleRevision({ revision: current })
}
