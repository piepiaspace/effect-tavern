import { NodeId } from "../ids.ts"
import type { ObjectId } from "../storage.ts"
import * as Log from "../log.ts"
import { makeBlockedBackoff } from "./backoff.ts"
import type { Emit } from "./events.ts"
import type { PipelinePolicy } from "../plan.ts"
import type { LogicTrigger } from "../session-command.ts"
import type { Turn, Call, Store, Filed } from "../session.ts"

/** What a turn was made of beyond what its node holds: the action rolled before it (a swipe rolls it again), the facts
 *  it set down (the scene record and theaters read when it has no prose), the stages its command asked for (its
 *  siblings and the background passes after it read them), and whose its prose was when supplied. Kept in memory
 *  for the nodes this process landed; Cut 3 persists them on the node (`pre.act`, `facts`, `frozenPlan`) and this
 *  map goes. */
export interface TurnSources {
  readonly action?: LogicTrigger
  readonly facts?: string
  readonly stages?: PipelinePolicy
  readonly supplied?: "caller" | "player"
}

/** A story's log and what its runs remember beside it: the blocked passes (`backoff`), the nodes a dream (`tried`)
 *  or a handoff (`handed`) was started at, so one that fails is not started again every turn, and what each turn was
 *  made of (`kept`). */
export const storyLog = (store: Store | undefined) => {
  const held = Log.hold<Turn, Filed>(store)
  for (const t of held.log.nodes.values()) {
    if (!t.patches || !t.deliveries)
      throw new Error(
        "unsupported story format (requires transactions and delivery snapshots); export or migrate it before opening",
      )
    if ("settlementStatus" in t || "passageStatus" in t)
      throw new Error(
        "unsupported story format (settlement fields from before stage outcomes); migrate it before opening",
      )
  }
  const chain = (id: NodeId | null) => Log.chain(held.log, id)
  const turnOf = (id: NodeId) => Log.get(held.log, id)
  /** An action's node change, with every call the action reported since its last filing filed under that node in the
   *  same store write, and the note bodies the change names. A commit that is not the running action's (a skip, a field set, a checkout, a drop) goes to
   *  `held.commit` itself and takes no action's calls. */
  const commit = (emit: Emit | undefined, written: Log.Written<Turn>, bodies?: ReadonlyMap<ObjectId, string>) => {
    const node = written[1].node ?? written[1].nodes?.[0]
    const calls = node && emit ? emit.take() : []
    const filed = node && (calls.length || bodies?.size)
    return held.commit(written, filed ? { node: node.id, calls, ...(bodies?.size && { bodies }) } : undefined)
  }
  /** Calls no node change took, filed under `at` with a node-less change (head where it is): nothing on the stream. A
   *  node no longer in the log files nothing; the store files nothing under a node its rows no longer hold (a late
   *  finalizer after its story was removed). */
  const file = (at: NodeId | undefined, calls: readonly Call[]) => {
    if (at === undefined || !calls.length || !held.log.nodes.has(at)) return
    held.commit([held.log, { head: held.log.head }], { node: at, calls })
  }
  /** What an action files of the calls left when it exits: under the last node its stream reported, or else `named`,
   *  the node the action is about (a stage run on it). A turn that failed before any node landed files
   *  nothing: its calls stay in the logbook's file. */
  const rest =
    (named?: NodeId) =>
    (calls: readonly Call[], last: NodeId | undefined): void =>
      file(last ?? named, calls)
  return {
    held,
    chain,
    turnOf,
    commit,
    file,
    rest,
    backoff: makeBlockedBackoff(),
    tried: new Set<NodeId>(),
    handed: new Set<NodeId>(),
    kept: new Map<NodeId, TurnSources>(),
  }
}
export type StoryLog = ReturnType<typeof storyLog>
