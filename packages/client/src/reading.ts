import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import {
  emptyDraft,
  type DraftModel,
  cancelRevise,
  composition,
  hasDraft,
  landRevise,
  queued,
  revising,
} from "./composition.ts"
import type { Queued } from "./prompt-draft.ts"
import type { Revision } from "./revision.ts"
// A Reading (#123): everything the client holds of one story. The slots are the atoms the
// components draw (the timeline, the card, the running prose, the typewriter's queue, the editor and the unified
// composition) and the turn's streams; this module is the one list of which of them are a story's. One Reading is
// in the slots, the rest are records: what the server does not hold of a story the player left (the half-typed line,
// its note, the armed invoke, the line waiting for the turn in flight), by story id, bounded at the tab cap, the oldest
// dropped; the device keeps them past a reload (draft-store.ts). Activate is the way in: it puts
// the story's record back, then always reads the story afresh (open, nodes, card, its turn in flight) and lands what it
// read in one step, its name with it: until then the story before stays whole on the page, so no card is ever drawn over
// another story's timeline (its views would mount there, scripts and all, and again on their own); activate(null)
// empties the slots and names no story (`stories.current` null: a card tab, an empty library); deactivate keeps
// the record, stops reading the streams (the turn runs on, on the server) and empties the slots. A record never holds
// the log: caching it would save one millisecond-scale local read and buy an invalidation problem (a turn running when
// the player left has moved on by the time they come back), so the timeline and card are read again. A
// deleted story leaves no record (`drop`: a library made before autoincrement hands a deleted id to the next story,
// whose composer must not get the dead one's line), and its id named again is read afresh. Activations run one at a
// time: a second waits for the first, so a slow read never lands in the next story's slots; the record goes back
// before any read, so a switch away mid-read records the line, not the emptied boxes.
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { draft, type DraftMeta, draftText, editing, error, log } from "./turn-state.ts"
import { registry } from "./atom.ts"
import { stories } from "./library.ts"
import { acceptListing } from "./story-wire.ts"
import { opening, turn } from "./turn.ts"
import * as wire from "./wire.ts"
import type { Listing } from "./wire.ts"

export interface Deps {
  openStory: (id: StoryId, signal?: AbortSignal) => Promise<Listing> // the blank PUT: the server checks the id and answers the listing on it
  readNodes: (id: StoryId, signal?: AbortSignal) => Promise<() => void> // the read; the call it returns lands it
  readCard: (id: StoryId, signal?: AbortSignal) => Promise<() => void>
  attach: () => void
  abandon: () => void
}
/** A line sent and not landed when the story was left: its draft, and the id the timeline would have given next (a node
 *  under the draft's parent from there on is that line's). */
type InFlight = { readonly draft: DraftMeta; readonly next: number }
export type Unsent = {
  readonly composition: DraftModel
  readonly revising: Revision<DraftModel> | null
  /** Parked by leaving: the turn it waited for lands out of sight. */
  readonly queued: Queued<DraftModel> | null
}
type Kept = Unsent & { readonly sent: InFlight | null }
const cap = 8 // the tab cap

export const createReading = (d: Deps) => {
  const records = new Map<StoryId, Kept>() // insertion order is age: a write moves the story to the newest end
  let active: StoryId | null | undefined // undefined: nothing in the slots (before the first activate, after a deactivate)
  let sent: InFlight | null = null // the record's, from its story's activation until its reads land
  let loaded = false // draft ownership begins before the reads; only a completed activation can be skipped
  let controller: AbortController | null = null
  let generation = 0
  const inSlots = (): Unsent => {
    const next = registry.get(queued)
    return {
      composition: registry.get(composition),
      revising: registry.get(revising),
      queued: next && { ...next, parked: true },
    }
  }
  const clearSlots = (): void => {
    if (active != null) {
      records.delete(active)
      const d = registry.get(draft)
      records.set(active, {
        ...inSlots(),
        // a failed turn's line is back in the box already
        sent: d?.composition && !registry.get(error) ? { draft: d, next: registry.get(log).next } : sent,
      })
      if (records.size > cap) records.delete(records.keys().next().value!)
    }
    active = undefined
    loaded = false
    sent = null
    d.abandon() // the streams, the draft and its queue, the error
    registry.set(composition, emptyDraft())
    registry.set(revising, null)
    registry.set(queued, null)
    registry.set(editing, null)
  }
  /** The story out of the slots: what the server does not hold into its record, the streams closed, the slots empty. */
  const deactivate = (): void => {
    generation++
    controller?.abort()
    controller = null
    registry.set(opening, false)
    clearSlots()
  }
  /** A story into the slots, superseding and aborting any activation still in flight; the same loaded story does
   *  nothing. Null is no story (a tab on a card's page, an empty library): the slots empty, the log empty, and the
   *  listing names no story, so every request after is the install's. Which card the view shows is the caller's
   *  (tabs.ts, pages.ts). */
  const activate = async (id: StoryId | null, externalSignal?: AbortSignal): Promise<void> => {
    if (externalSignal?.aborted) return
    if (id === active && loaded) return
    controller?.abort()
    const ctl = new AbortController()
    controller = ctl
    const gen = ++generation
    const isCurrent = () => gen === generation && !ctl.signal.aborted
    const onExternalAbort = () => ctl.abort()
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true })
    clearSlots()
    active = id
    if (id === null) {
      externalSignal?.removeEventListener("abort", onExternalAbort)
      if (controller === ctl) controller = null
      registry.set(opening, false)
      registry.set(log, L.of<Node>())
      const lib = registry.get(stories)
      if (lib) registry.set(stories, { ...lib, current: null }) // no story named: requests are the install's
      loaded = true
      return
    }
    const r = records.get(id) // before any read: the reads touch neither the boxes nor the invoke
    if (r) {
      registry.set(composition, r.composition)
      registry.set(revising, r.revising)
      registry.set(queued, r.queued)
      sent = r.sent
    }
    registry.set(opening, true)
    try {
      // Fire listing, timeline, and card reads concurrently; superseded activations abort and never commit stale state.
      const [opened, nodesRead, cardRead] = await Promise.allSettled([
        d.openStory(id, ctl.signal),
        d.readNodes(id, ctl.signal),
        d.readCard(id, ctl.signal),
      ])
      if (!isCurrent()) return
      if (opened.status === "rejected") throw opened.reason
      acceptListing(opened.value) // the rows; the story left is `current` until this one lands
      registry.update(stories, (lib) => lib && { ...lib, current: id }) // every request after names this story
      if (nodesRead.status === "fulfilled") nodesRead.value()
      if (cardRead.status === "fulfilled") cardRead.value()
      if (nodesRead.status === "rejected") throw nodesRead.reason
      if (cardRead.status === "rejected") throw cardRead.reason
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort)
      if (controller === ctl) controller = null
      if (gen === generation) registry.set(opening, false)
    }
    if (!isCurrent()) return
    const rev = registry.get(revising)
    if (rev && !registry.get(log).nodes.has(rev.node)) cancelRevise()
    if (sent) {
      const { draft: left, next } = sent
      sent = null
      registry.set(draft, left)
      registry.set(draftText, "")
      if ([...registry.get(log).nodes.values()].some((n) => n.parent === left.parent && n.id >= next)) {
        landRevise()
        registry.set(draft, null)
      }
    }
    d.attach()
    loaded = true
  }
  /** Deleted stories: their records gone; the active one among them leaves the slots unrecorded, so the next activate,
   *  of its id too, reads afresh. */
  const drop = (ids: readonly StoryId[]): void => {
    for (const id of ids) records.delete(id)
    if (active != null && ids.includes(active)) active = undefined
  }
  /** Every story's unsent words, the one in the slots among them; and those of a page before this one put back. */
  const unsent = (): ReadonlyMap<StoryId, Unsent> => {
    const all = new Map<StoryId, Unsent>()
    for (const [id, { composition, revising, queued }] of records) all.set(id, { composition, revising, queued })
    if (active != null) all.set(active, inSlots())
    for (const [id, u] of all) if (!hasDraft(u.composition) && !u.revising && !u.queued) all.delete(id)
    return all
  }
  const recall = (id: StoryId, unsent: Unsent): void => void records.set(id, { ...unsent, sent: null })
  return { activate, deactivate, drop, unsent, recall }
}
export type Reading = ReturnType<typeof createReading>

export const reading: Reading = createReading({
  openStory: wire.openStory,
  readNodes: wire.readNodes,
  readCard: wire.readCard,
  attach: turn.attach,
  abandon: turn.abandon,
})
