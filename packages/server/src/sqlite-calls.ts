import { NodeId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
// Inspector traces for the most recently filed nodes across all branches of a story. Calls are written by the story's
// store (sqlite-stories.ts `store`), in the batch that writes the node change they ride on; this module reads them and builds
// the filing steps.
import type { ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import { readBatch, rows, run, type BatchDatabase, type Step } from "./sqlite-batch.ts"
import { gcHashesSteps } from "./sqlite-queries.ts"
import { createDehydrateCache, dehydrateCall, hydrateCall } from "./stored-call.ts"
import type { Call, FiledCall } from "@effect-tavern/runtime/src/session.ts"

export const traced = 200
const DEFAULT_MAX_KNOWN_HASHES = 4096

class LruSet<T> {
  readonly #set = new Set<T>()
  readonly #max: number

  constructor(max: number) {
    this.#max = max
  }

  has(value: T): boolean {
    if (!this.#set.has(value)) return false
    this.#set.delete(value)
    this.#set.add(value)
    return true
  }

  add(value: T): void {
    if (this.#max <= 0) return
    if (this.#set.has(value)) this.#set.delete(value)
    this.#set.add(value)
    if (this.#set.size > this.#max) {
      const oldest = this.#set.values().next().value
      if (oldest !== undefined) this.#set.delete(oldest)
    }
  }

  delete(value: T): void {
    this.#set.delete(value)
  }

  clear(): void {
    this.#set.clear()
  }
}

/** A conversation's calls, read as the kind of its row files them: a story's `Call`s (the default), a free chat's
 *  `ChatCall`s (one per step of its tool loop, each its step's request as sent). */
export function storyCalls<C extends FiledCall = Call>(db: BatchDatabase, story: StoryId) {
  const cache = createDehydrateCache()
  const knownHashes = new LruSet<string>(DEFAULT_MAX_KNOWN_HASHES)

  /** Each call under its node with the sequence number it was filed at. */
  function entries(node?: NodeId): { node: NodeId; seq: number; call: C }[] {
    const scope = node === undefined ? "story=?" : "story=? and node=?"
    const params = node === undefined ? [story] : [story, node]
    const [calls, dictionary] = readBatch(db, [
      rows(`select node,seq,json from call where ${scope} order by seq`, ...params),
      rows(
        `select hash,encoding,body from blob where hash in
           (select r.hash from call c join call_ref r on r.seq=c.seq where ${scope})`,
        ...params,
      ),
    ]) as [{ rows: [number, number, string][] }, { rows: [ObjectId, string, string][] }]
    const objects = new Map<ObjectId, string>()
    for (const [hash, encoding, body] of dictionary.rows) {
      if (encoding !== "utf8") throw new Error(`Unsupported stored text encoding: ${encoding}`)
      objects.set(hash, body)
    }
    // Stored calls contain the JSON projection of the runtime event. The codec checks its envelope and root.
    return calls.rows.map(([id, seq, json]) => ({
      node: NodeId.make(id),
      seq,
      call: hydrateCall(JSON.parse(json), objects) as unknown as C,
    }))
  }
  function read(node?: NodeId) {
    const by: Record<NodeId, C[]> = {}
    for (const e of entries(node)) (by[e.node] ??= []).push(e.call)
    return by
  }

  /** Prepare the steps that file `calls` under `node`, plus a `commit` callback to record confirmed hashes and remove
   *  evicted hashes in `knownHashes` only after the caller's write batch commits. */
  function prepare(node: NodeId, calls: readonly FiledCall[]): { steps: Step[]; commit: () => void } {
    if (!calls.length) return { steps: [], commit: () => {} }
    const packed = calls.map((call) => dehydrateCall(call, cache))
    const objects = new Map<ObjectId, string>()
    for (const call of packed) for (const [hash, body] of call.objects) objects.set(hash, body)

    const unknownHashes: ObjectId[] = []
    for (const hash of objects.keys()) {
      if (!knownHashes.has(hash)) unknownHashes.push(hash)
    }

    const expiredQuery = rows(
      `with expired(node) as (
         select node from call
         where story=?1 and node<>?2
           and not exists (select 1 from agent_checkpoint a where a.story=?1 and a.node=call.node)
         group by node order by max(seq) desc limit -1 offset ?3
       )
       select distinct e.node, r.hash
       from expired e
       left join call c on c.story=?1 and c.node=e.node
       left join call_ref r on r.seq=c.seq`,
      story,
      node,
      traced - 1,
    )

    let missingRows: [ObjectId][] = []
    let expiredRows: [NodeId, ObjectId | null][] = []
    if (unknownHashes.length > 0) {
      const [missing, expired] = readBatch(db, [
        rows(
          "select value from json_each(?) where value not in (select hash from blob)",
          JSON.stringify(unknownHashes),
        ),
        expiredQuery,
      ]) as [{ rows: [ObjectId][] }, { rows: [NodeId, ObjectId | null][] }]
      missingRows = missing.rows
      expiredRows = expired.rows
    } else {
      const [expired] = readBatch(db, [expiredQuery]) as [{ rows: [NodeId, ObjectId | null][] }]
      expiredRows = expired.rows
    }

    const standing = (s: string, n: string) => `exists (select 1 from node where story=${s} and id=${n})`
    const steps: Step[] = []
    const now = Date.now()
    for (const [hash] of missingRows) {
      const body = objects.get(hash)!
      steps.push(
        run(
          `insert or ignore into blob(hash,encoding,body,byte_len,created_at)
           select ?1,'utf8',?2,length(cast(?2 as blob)),?3 where ${standing("?4", "?5")}`,
          hash,
          body,
          now,
          story,
          node,
        ),
      )
    }
    for (const { envelope, objects } of packed) {
      steps.push(
        run(
          `insert into call(story,node,json) select ?1,?2,?3 where ${standing("?1", "?2")}`,
          story,
          node,
          JSON.stringify(envelope),
        ),
      )
      // call_ref has its own rowids. max(call.seq) stays fixed as each edge lands.
      if (objects.size)
        steps.push(
          run(
            `insert into call_ref(seq,hash) select (select max(seq) from call),value from json_each(?3) where ${standing("?1", "?2")}`,
            story,
            node,
            JSON.stringify([...objects.keys()]),
          ),
        )
    }
    const expiredHashes = new Set<ObjectId>()
    if (expiredRows.length) {
      const expiredNodes = new Set<NodeId>()
      for (const [id, hash] of expiredRows) {
        expiredNodes.add(id)
        if (hash !== null) expiredHashes.add(hash)
      }
      for (const id of expiredNodes) steps.push(run("delete from call where story=? and node=?", story, id))
      steps.push(...gcHashesSteps([...expiredHashes], 0))
    }
    return {
      steps,
      commit: () => {
        for (const hash of unknownHashes) knownHashes.add(hash)
        for (const hash of expiredHashes) knownHashes.delete(hash)
      },
    }
  }

  return {
    list: () => read(),
    get: (node: NodeId): C[] => read(node)[node] ?? [],
    /** The last call of `node` that failed (an upstream's refusal, or a request refused before it left), with
     *  the sequence number it was filed at; none when none of its calls is still traced, or none failed. */
    failed: (node: NodeId): { seq: number; call: C } | undefined =>
      entries(node).findLast((e) => {
        const c = e.call as { fault?: unknown; wireError?: unknown }
        return c.fault !== undefined || c.wireError !== undefined
      }),
    prepare,
    /** The steps that file `calls` under `node`, for the caller's one write batch, after the node's own row: missing
     *  blobs, the calls with their refs, and the eviction past `traced` (filing makes this node newest, including on an
     *  amend; the newest traced - 1 other nodes keep theirs). One read batch first: which blobs are new, which nodes
     *  expire. Every insert stands on the node's row: a node gone by then (a late filing after its story was removed)
     *  files nothing. */
    file: (node: NodeId, calls: readonly FiledCall[]): Step[] => prepare(node, calls).steps,
    /** Clear confirmed blob hashes when the store reloads. */
    reset: () => {
      knownHashes.clear()
    },
    /** Remove hashes that may have been garbage-collected by another path in the same store. */
    forget: (hashes: readonly string[]) => {
      for (const hash of hashes) knownHashes.delete(hash)
    },
  }
}
