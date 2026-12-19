import type { JsonPatch, Schema } from "effect"
import { isTurnInput, type Turn } from "./journal.ts"
import { applyPatch } from "./state.ts"
// A node's state, from its facts by source: its parent's state, then `pre`, then `record`, then its `amendments` in
// the order they happened. Schema-free: what a folded state must satisfy is the caller's (`refuse`), and every reader
// folds through derived.ts `foldIn`, which knows the state's shape. spec/CausalFold.tla checks it.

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

/** The fold. Each source's patch is replayed whole; `refuse` judges the state it leaves, and a source it gives a reason
 *  for lands nothing (its events stand: they are what was told). Whole, never op by op: a stored patch may pass through
 *  states its shape does not admit on its way to one it does. */
export const foldTurn = (
  prev: Schema.Json,
  t: Pick<Turn, "input" | "pre" | "record" | "amendments">,
  refuse?: (state: Schema.Json) => string | undefined,
): TurnFold => {
  const dropped: Dropped[] = []
  const step = (cur: Schema.Json, at: SourceAt, patch: readonly JsonPatch.JsonPatchOperation[]) => {
    const next = replayPatch(cur, patch)
    const reason = next === cur ? undefined : refuse?.(next)
    if (reason === undefined) return next
    dropped.push({ at, reason })
    return cur
  }
  const pre = step(prev, "pre", t.pre?.patches ?? [])
  let state = step(pre, "record", t.record?.patches ?? [])
  const after = [...(t.record?.events ?? [])]
  for (const [i, a] of (t.amendments ?? []).entries()) {
    state = step(state, i, a.patches)
    if (a.kind === "act") after.push(...a.events)
  }
  const preEvents = t.pre?.events ?? []
  const events = preEvents.length ? [...preEvents, ...after] : after
  return { pre, state, events, post: isTurnInput(t.input) ? after : events, ...(dropped.length && { dropped }) }
}

/** The seed card.logic.act draws for the `n`th act on a node (`pre.act` is the first): stored on the act, never
 *  drawn again. For one node it never repeats across `n` (1013904223 is odd). */
export const actSeed = (nodeId: number, n: number): number => (((nodeId + 1) * 2654435761) ^ (n * 1013904223)) >>> 0
