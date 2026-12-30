// What a story reads as to its clients and views, whole (`GET /nodes`) or as far as its background has moved it.
import type { Schema } from "effect"
import type * as L from "./log.ts"
import type { TimelineNode } from "./projection.ts"
import type { Revision } from "./revision.ts"

/** A story before its first turn as its views read it (frontend/project.ts `eligibleEmptyViews`): the guarded views
 *  whose `when` holds on the card's starting state, as a node's `applicableViews` hold on its turn. */
export interface EmptyStory {
  readonly applicableViews?: readonly string[]
  /** Where the card has views: its starting state and what its code derives from it, what a view mounted there reads
   *  as `state` and `derived`. */
  readonly state?: Schema.Json
  readonly derived?: Readonly<Record<string, Schema.Json>>
}

/** A story's log as a client reads it (`GET /nodes`): the revision it stands at, and the story before its first turn
 *  (`empty`), what a head of null shows. */
export interface TimelineSnapshot extends L.Snapshot<TimelineNode> {
  readonly revision: Revision
  /** How far the background's own writes have got (library.ts `Activity.contentRevision`): what `since` is asked with. */
  readonly contentRevision: number
  readonly empty: EmptyStory
}
