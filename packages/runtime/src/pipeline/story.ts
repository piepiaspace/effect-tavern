import { NodeId } from "../ids.ts"
import * as Log from "../log.ts"
import type { Emit } from "./events.ts"
import type { Turn, Call, Store, Filed } from "../session.ts"

export const storyLog = (store: Store | undefined, seed: number) => {
  const held = Log.hold<Turn, Filed>(store)
  for (const t of held.log.nodes.values()) {
    if (!t.changes || !t.deliveries || !t.opportunities)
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
   *  same store write. A commit that is not the running action's (a skip, a field set, a checkout, a drop) goes to
   *  `held.commit` itself and takes no action's calls. */
  const commit = (emit: Emit, written: Log.Written<Turn>) => {
    const node = written[1].node
    const calls = node ? emit.take() : []
    return held.commit(written, node && calls.length ? { node: node.id, calls } : undefined)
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
  let seeds = [...held.log.nodes.values()].reduce((n, t) => t.beats.reduce((n, b) => Math.max(n, b.seed), n), seed)
  return { held, chain, turnOf, commit, file, rest, nextSeed: () => ++seeds }
}
export type StoryLog = ReturnType<typeof storyLog>
