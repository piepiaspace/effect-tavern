import type { JsonPatch, Schema } from "effect"
import { isTurnInput, type Turn } from "./journal.ts"
import { applyPatch } from "./state.ts"
// A node's state, from its facts by source: its parent's state, then `pre`, then `record`, then its `amendments` in
// the order they happened. Schema-free: what a folded state must satisfy and how a write by anyone but card.logic lands
// are the caller's (`FoldRules`), and every reader folds through derived.ts `foldIn`, which knows the state's shape.
// spec/CausalFold.tla checks it.

/** A stored patch replayed over its parent's state as it is now. A fact on an ancestor (a record rerun, a setField) is
 *  never refused for what came after it, so an op may meet a path that is gone: it is skipped here and stays on its
 *  node, and the rest of the patch still lands. A `replace` whose key is gone is gone with it, never turned into an
 *  `add`: the key may have left with a union branch the rerun switched or an array it shortened, and adding it back
 *  would write a field the state's shape no longer has (spec/CausalFold.tla `Apply`). */
export const replayPatch = (base: Schema.Json, patch: readonly JsonPatch.JsonPatchOperation[]): Schema.Json => {
  if (!patch.length) return base
  try {
    return applyPatch(base, patch)
  } catch {
    let cur = base
    for (const op of patch) {
      try {
        cur = applyPatch(cur, [op])
      } catch {
        // the op's path is gone: nothing of it stands
      }
    }
    return cur
  }
}

/** Where a source sits in a node's fold: its pre, its record, or its amendment at that index. */
export type SourceAt = "pre" | "record" | number
/** A source whose patches the fold did not land, and why: it stays stored on its node. */
export interface Dropped {
  readonly at: SourceAt
  readonly reason: string
}

export interface TurnFold {
  /** The state after `pre`: what the turn's gate, its narrator and its record read. */
  readonly pre: Schema.Json
  readonly state: Schema.Json
  /** Every event the node's facts emitted, in fold order. */
  readonly events: readonly string[]
  /** The events no gate of the node's own read: record's and each act's, and a greeting's own (it has no gate), which
   *  the next turn's gate reads. */
  readonly post: readonly string[]
  /** The sources `refuse` turned away, in fold order; absent when every one landed. */
  readonly dropped?: readonly Dropped[]
}

/** What a node's fold reads of it: its sources, and its input (a turn's gate read its pre's events). */
export type Sources = Pick<Turn, "input" | "pre" | "record" | "amendments">
type Patch = readonly JsonPatch.JsonPatchOperation[]
export interface FoldRules {
  /** Why a state may not stand (its shape's misfit). */
  readonly refuse?: (state: Schema.Json) => string | undefined
  /** How a write by anyone but card.logic (record's patch, a setField) lands; replayed as it is when absent. */
  readonly others?: (state: Schema.Json, patch: Patch) => Schema.Json
}

/** The fold, a step per source (spec/CausalFold.tla `Step`). A source's patch lands whole (card.logic's `pre`, an act
 *  and a migrated amendment replayed as they are, record's and a setField through `others`); `refuse` judges the state
 *  it leaves when the state it landed on stood, and a source it gives a reason for lands nothing (its events stand: they
 *  are what was told). Whole, never op by op: a stored patch may pass through states its shape does not admit on its way
 *  to one it does. */
export const foldTurn = (prev: Schema.Json, t: Sources, rules: FoldRules = {}): TurnFold => {
  const { refuse, others = replayPatch } = rules
  const dropped: Dropped[] = []
  const step = (cur: Schema.Json, at: SourceAt, patch: Patch, logic: boolean) => {
    if (!patch.length) return cur
    const next = logic ? replayPatch(cur, patch) : others(cur, patch)
    const reason = refuse === undefined || refuse(cur) !== undefined ? undefined : refuse(next)
    if (reason === undefined) return next
    dropped.push({ at, reason })
    return cur
  }
  const pre = step(prev, "pre", t.pre?.patches ?? [], true)
  let state = step(pre, "record", t.record?.patches ?? [], false)
  const after = [...(t.record?.events ?? [])]
  for (const [i, a] of (t.amendments ?? []).entries()) {
    state = step(state, i, a.patches, a.kind !== "setField")
    if (a.kind === "act") after.push(...a.events)
  }
  const preEvents = t.pre?.events ?? []
  const events = preEvents.length ? [...preEvents, ...after] : after
  return { pre, state, events, post: isTurnInput(t.input) ? after : events, ...(dropped.length && { dropped }) }
}

/** The seed card.logic.act draws for the `n`th act on a node (`pre.act` is the first): stored on the act, never
 *  drawn again. For one node it never repeats across `n` (1013904223 is odd). */
export const actSeed = (nodeId: number, n: number): number => (((nodeId + 1) * 2654435761) ^ (n * 1013904223)) >>> 0
