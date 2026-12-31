import { NodeId } from "../ids.ts"
import { revisionClock, type Revision, type RevisionClock } from "../revision.ts"
import type { ObjectId } from "../storage.ts"
import * as Log from "../log.ts"
import { makeBlockedBackoff } from "./backoff.ts"
import type { Emit } from "./events.ts"
import type { Turn, Call, Store, Filed } from "../session.ts"

/** A story's log and what its runs remember beside it: the blocked passes (`backoff`), and the nodes a dream was started
 *  at (`tried`), so one that fails is not started again every turn. Its revision
 *  (revision.ts) moves with every commit that lands a node, drops one or moves head; a commit marked `quiet` (the
 *  background's own keeping) and a trace filed beside a node leave it where it is. Each commit answers with the revision
 *  it leaves, so a change is stamped with exactly that one. */
export const storyLog = (store: Store | undefined, clock: RevisionClock = revisionClock()) => {
  const inner = Log.hold<Turn, Filed>(store)
  const localCalls = new Map<NodeId, Call[]>()
  const rememberCalls = (meta?: Filed) => {
    if (!meta?.calls.length) return
    const list = localCalls.get(meta.node) ?? []
    list.push(...meta.calls)
    localCalls.delete(meta.node)
    localCalls.set(meta.node, list)
    for (const old of localCalls.keys()) {
      if (localCalls.size <= 200) break
      localCalls.delete(old)
    }
  }
  const held = {
    get log() {
      return inner.log
    },
    commit: (written: Log.Written<Turn>, meta?: Filed, quiet = false): Log.Change<Turn> & { revision: Revision } => {
      const head = inner.log.head
      const c = inner.commit(written, meta)
      rememberCalls(meta)
      if (c.dropped?.length) for (const id of c.dropped) localCalls.delete(id)
      const moved = !!c.node || !!c.nodes?.length || !!c.dropped?.length || c.head !== head
      if (moved && quiet) clock.touch([...(c.nodes ?? []), ...(c.node ? [c.node] : [])].map((t) => t.id))
      return { ...c, revision: moved && !quiet ? clock.tick() : clock.now() }
    },
  }
  for (const t of held.log.nodes.values()) {
    if (!t.proseStatus || !t.deliveries)
      throw new Error("unsupported story format (a node from before facts by source); migrate it before opening")
  }
  // A node still `pending` belongs to a run that died with its process: no run holds a story being opened (one holder
  // at a time: session.ts `Store`), so its prose failed, its pre and plan standing for a retry. One write, before any
  // action reads the log.
  const orphans = [...held.log.nodes.values()].filter((t) => t.proseStatus === "pending")
  if (orphans.length) {
    const swept: Log.Change<Turn> = {
      nodes: orphans.map((t) => ({ ...t, proseStatus: "failed" as const })),
      head: held.log.head,
    }
    held.commit([Log.apply(held.log, swept), swept])
  }
  const chain = (id: NodeId | null) => Log.chain(held.log, id)
  const turnOf = (id: NodeId) => Log.get(held.log, id)
  /** An action's node change, with every call the action reported since its last filing filed under that node in the
   *  same store write, and the note bodies the change names. A commit that is not the running action's (a skip, a field set, a checkout, a drop) goes to
   *  `held.commit` itself and takes no action's calls. */
  const commit = (
    emit: Emit | undefined,
    written: Log.Written<Turn>,
    bodies?: ReadonlyMap<ObjectId, string>,
    quiet = false,
  ) => {
    const node = written[1].node ?? written[1].nodes?.[0]
    const calls = node && emit ? emit.take() : []
    const filed = node && (calls.length || bodies?.size)
    return held.commit(written, filed ? { node: node.id, calls, ...(bodies?.size && { bodies }) } : undefined, quiet)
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
    /** The revision the story stands at. */
    revision: clock.now,
    /** What a stored copy of its timeline is good for (revision.ts `tag`). */
    tag: clock.tag,
    /** What the background has written beside it (revision.ts `content`). */
    content: clock.content,
    chain,
    turnOf,
    callsOf: (id: NodeId): readonly Call[] | undefined => localCalls?.get(id),
    commit,
    file,
    rest,
    backoff: makeBlockedBackoff(),
    tried: new Set<NodeId>(),
  }
}
export type StoryLog = ReturnType<typeof storyLog>
