// The open story as the client holds it: the log tree, a replica of the server's (runtime log.ts, fed by the snapshot
// and by `change` events; head is where the reader is, and the server keeps it), the draft whose prose streams over
// it, and the run in flight: its stage, the node it is on, the plan it froze, its failure. A turn's node is written
// pending before its first model call, so the draft streams over a node already in the log and that node lands in
// place when the run settles it (story-events.ts `apply`); a passage opens a new draft under the node it follows. A failed
// turn keeps its draft as a ghost under `error`.
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { ExecutionPlan, StandingPlan } from "@effect-tavern/runtime/src/plan.ts"
import type { EmptyStory } from "@effect-tavern/runtime/src/api.ts"
import type {
  Attach,
  Draft as SharedDraft,
  Failure,
  TimelineEvent as Event,
  TimelineNode as Node,
} from "@effect-tavern/runtime/src/projection.ts"
import type { Revision } from "@effect-tavern/runtime/src/revision.ts"
import type { Phase } from "@effect-tavern/runtime/src/session.ts"
import * as Atom from "./atom.ts"
import { storyCard } from "./card-view.ts"
import type { DraftModel } from "./composition.ts"
import type { Revision as Revised } from "./revision.ts"
import type { Key } from "./i18n.ts"

export const stageNames: Record<Phase, Key> = {
  lookup: "settings.stageLookup",
  direct: "settings.stageDirect",
  narrate: "settings.stageNarrate",
  polish: "settings.stagePolish",
  record: "settings.stageRecord",
}

export type Id = NodeId
/** What this client sent the draft with (composition.ts): the box as it was, and the revision it was sent as. */
type SentWith = { composition?: DraftModel; revision?: Revised<DraftModel> | null; thinking?: boolean }
export type DraftMeta = Omit<SharedDraft, "text"> & SentWith
export type Draft = SharedDraft & SentWith
export type Wire = Event | ({ kind: "error" } & Failure) | Attach | { kind: "streamEnd" }

export const log = Atom.make<L.Log<Node>>(L.of<Node>())
/** The revision the story stood at in what the client last read of it (`GET /nodes`, a change on a stream): what a
 *  view's write names it decided on (runtime revision.ts). Null before the story is read. */
export const revision = Atom.make<Revision | null>(null)
/** How far the background's own writes have been read into the log, and of which story (a timeline's `contentRevision`):
 *  a listing that has gone further has something the log has not (story-wire.ts `watchBackground`). */
export const contentRead = Atom.make<{ readonly story: StoryId; readonly at: number } | null>(null)
/** The story before its first turn as its views read it (`GET /nodes`'s `empty`): what a head of null mounts. Read
 *  again with the nodes whenever the card or rows move the timeline (stage-sync.ts). */
export const emptyStory = Atom.make<EmptyStory>({})
export const draft = Atom.make<DraftMeta | null>(null)
/** The prose streaming into the open draft, apart from `draft` metadata so `text-delta` events never wake readers of
 *  draft metadata (`createReaderDraft`, `drafting`, `draftParent`). */
export const draftText = Atom.make("")
/** A draft is open, and the node it hangs under (`undefined` with none; `null` is a draft at the root). */
export const drafting = Atom.make((get) => get(draft) !== null)
export const draftParent = Atom.make((get) => {
  const d = get(draft)
  return d ? d.parent : undefined
})
export const stage = Atom.make<Phase | null>(null)
/** The prose is done and the turn settles (polish, record): the queue plays out. */
export const settling = (phase: Phase | null): boolean => phase === "polish" || phase === "record"
/** The node the turn in flight is on once it is on one (the last it landed, or the node a stage action is about): a
 *  stage running there is the run's to say, never the node's (a node stores outcomes only). */
export const runNode = Atom.make<Id | null>(null)
/** The post-prose stage running on `id` now (`polish` or `record`). */
export const isSettlingNode = Atom.selector<Id>(() => (working() && settling(stage()) ? runNode() : null))
export const editing = Atom.make<Id | null>(null) // the node whose prose is a textarea in place (Edit), until sent or cancelled
export const isEditing = Atom.selector<Id>(() => editing())
export const error = Atom.make<(Failure & { node?: Id }) | null>(null)
export const isErrorNode = Atom.selector<Id>(() => error()?.node ?? null)
/** The turn's stream broke (the phone went to the background, the network dropped) and reading the story again failed
 *  too (turn.ts `reconnect`): the draft stays as it was, held, under a "connection lost" line with a retry. */
export const lost = Atom.make(false)
/** The node of an active demand, kept on failure so its row can show the error. */
export const demanded = Atom.make<Id | null>(null)
export const isDemanded = Atom.selector<Id>(() => demanded())
/** A turn in flight: a draft that is not the ghost of a failed one, or any stage running (a demand runs one with no
 *  draft, and two streams would interleave into one `apply` queue). What holds the composer, the story and a new root. */
export const openStreams = Atom.make(0)
export const working = Atom.make(
  (get) => get(openStreams) > 0 || (get(drafting) && get(error) === null) || get(stage) !== null,
)
/** A demand or a field edit updates the mounted HUD in place. A new turn waits for all record calls. */
export const latestViewsReady = Atom.make(
  (get) => !get(working) || get(demanded) !== null || (get(stage) === null && !get(drafting)),
)
/** The plan the turn in flight froze (its `plan` event), until its run is over. */
export const runPlan = Atom.make<ExecutionPlan | null>(null)
/** The plan the open story runs: the turn in flight's, frozen, once it has one; else the plan a line sent at the head
 *  would run, as the story's view carries it (runtime library.ts `CardView.plan`). Resolved on the server either way. */
export const storyPlan = (): StandingPlan | undefined => runPlan() ?? storyCard.current?.plan
/** The logs a checkout put up as its guess (turn.ts `checkout`): head views hold their line while one stands, until a
 *  log the server sent replaces it (frontend snapshot.ts `createSettled`). */
const optimisticCheckouts = new WeakSet<L.Log<Node>>()
export const markOptimisticCheckout = (l: L.Log<Node>): void => void optimisticCheckouts.add(l)
export const isOptimisticCheckout = (l: L.Log<Node>): boolean => optimisticCheckouts.has(l)
