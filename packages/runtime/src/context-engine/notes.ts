// Plane 2: what a branch has learned, as keyed notes. A node carries only the changes made on it (`Turn.noteOps`); the
// notes in force anywhere are those changes folded from where its memory starts (epoch.ts `memoryEpoch`: the root, or
// the last reset), so a branch inherits its ancestors' notes, overrides them by key and never sees a sibling's. Bodies live apart, by content hash (StoryContextPort), shared by every branch.
import { Schema } from "effect"
import type { NodeId } from "../ids.ts"
import type { Turn } from "../journal.ts"
import { memoryEpoch } from "../epoch.ts"
import { Rejected } from "../rejected.ts"
import { hashUtf8, type ObjectId } from "../storage.ts"
import { foldAscii, matchesTerms, searchTerms, utf8Bytes } from "./evidence.ts"

export const MAX_KEY_DEPTH = 4
export const MAX_SUMMARY_CHARS = 200
/** The evidence a note keeps: the newest of what it cites, so a note rewritten for a hundred turns stays small. */
export const MAX_TURN_REFS = 32
/** A note's body, in UTF-8 bytes: half the evidence budget, so `host.notes.read` of one note always gives it whole and a
 *  dream can rewrite any note it opens. A longer subject is two notes, linked with [[other/key]]. */
export const MAX_NOTE_BODY_BYTES = 16 * 1024

/** A path of one to four names, in any script: `人物/林晚/态度`. The harness reads nothing into it but its prefixes. */
export const NoteKey = Schema.String.check(
  Schema.isPattern(/^(?:[^/\s\p{C}](?:[^/\p{C}]*[^/\s\p{C}])?)(?:\/[^/\s\p{C}](?:[^/\p{C}]*[^/\s\p{C}])?){0,3}$/u),
  Schema.isMaxLength(120),
)
const isKey = Schema.is(NoteKey)
/** Whether `raw`, once normalized, is a valid note key (1..4 segments, <=120 chars, no control characters). */
export const isNoteKey = (raw: string): boolean => isKey(cleanKey(raw))

export interface NoteMeta {
  readonly key: string
  readonly summary: string
  readonly bodyHash: ObjectId
  readonly turnRefs: readonly NodeId[] // the turns it was learned from, never empty, all on the node's own branch
  readonly updatedAtTurn: NodeId
  readonly supersedes?: ObjectId // the body this one replaced
}
/** A note recalled into Zone 4 on a turn: lightweight CAS reference, never a text copy or resident delivery. */
export interface NoteRecallSnapshot {
  readonly key: string
  readonly summary: string
  readonly bodyHash: ObjectId
  readonly turnRefs: readonly NodeId[]
}
export type NoteDeltaOp =
  | { readonly op: "upsert"; readonly note: NoteMeta }
  | { readonly op: "forget"; readonly key: string }
export type Notes = ReadonlyMap<string, NoteMeta>

/** A note as it is written: whole, its body in full. */
export interface NoteDraft {
  readonly key: string
  readonly summary: string
  readonly body: string
  readonly turnRefs: readonly number[]
}
/** Ops ready to land on a node, and the bodies they name. */
export interface NotePlan {
  readonly ops: readonly NoteDeltaOp[]
  readonly bodies: ReadonlyMap<ObjectId, string>
}

const keyOf = (op: NoteDeltaOp) => (op.op === "upsert" ? op.note.key : op.key)

const applied = (notes: Notes, ops: readonly NoteDeltaOp[]): Notes => {
  const next = new Map(notes)
  for (const op of ops) {
    // a rewritten note moves to the end: the map's order is the order notes were last written
    next.delete(keyOf(op))
    if (op.op === "upsert") next.set(op.note.key, op.note)
  }
  return next
}

/** The notes in force at the end of a path, remembered per turn: a turn that wrote none costs a field read. */
export const makeNoteFold = () => {
  interface Prefix {
    readonly prev: Prefix | undefined
    readonly notes: Notes
  }
  const base: Prefix = { prev: undefined, notes: new Map() }
  const byTurn = new WeakMap<Turn, Prefix>()
  return (path: readonly Turn[]): Notes => {
    let at = base
    for (const t of memoryEpoch(path)) {
      if (!t.noteOps?.length) continue
      const hit = byTurn.get(t)
      if (hit?.prev === at) at = hit
      else byTurn.set(t, (at = { prev: at, notes: applied(at.notes, t.noteOps) }))
    }
    return at.notes
  }
}

/** The bodies a node keeps alive: each note's own, and the one it replaced. */
export const noteHashes = (ops: readonly NoteDeltaOp[] | undefined): ObjectId[] => [
  ...new Set(
    (ops ?? []).flatMap((op) =>
      op.op === "upsert" ? [op.note.bodyHash, ...(op.note.supersedes ? [op.note.supersedes] : [])] : [],
    ),
  ),
]

/** All note body hashes a turn node references: both its `noteOps` and its `recalledNotes`. */
export const turnNoteHashes = (turn: {
  readonly noteOps?: readonly NoteDeltaOp[]
  readonly recalledNotes?: readonly NoteRecallSnapshot[]
}): ObjectId[] => [...new Set([...noteHashes(turn.noteOps), ...(turn.recalledNotes ?? []).map((n) => n.bodyHash)])]

/** Notes with at least one `turnRef` outside `activeWindowIds`, so their source is no longer in the narrator's window. */
export const dormantNotes = (notes: Notes, activeWindowIds: ReadonlySet<NodeId>): Notes => {
  const out = new Map<string, NoteMeta>()
  for (const [k, n] of notes) {
    if (n.turnRefs.some((id) => !activeWindowIds.has(id))) out.set(k, n)
  }
  return out
}

/** A node's ops after `next`: one op a key, the later one standing. */
export const mergeNoteOps = (
  had: readonly NoteDeltaOp[] | undefined,
  next: readonly NoteDeltaOp[],
): readonly NoteDeltaOp[] => {
  const keys = new Set(next.map(keyOf))
  return [...(had ?? []).filter((op) => !keys.has(keyOf(op))), ...next]
}

/** `ops` without the keys whose note changed between `then` and `now`: someone else wrote them while the ops were made. */
export const withoutTouched = (ops: readonly NoteDeltaOp[], then: Notes, now: Notes): readonly NoteDeltaOp[] =>
  ops.filter((op) => then.get(keyOf(op)) === now.get(keyOf(op)))

export const cleanKey = (raw: string): string =>
  raw
    .normalize("NFC")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean)
    .join("/")

/** What writing `draft` on the last node of `path` does. A note cites the turns it came from, and every one must be on
 *  this branch and still remembered: one without a source, or with a sibling's or one from before a reset, is refused. */
export const planUpsert = (path: readonly Turn[], notes: Notes, draft: NoteDraft): NotePlan => {
  const anchor = path.at(-1)
  if (!anchor) throw new Rejected({ message: "a note needs a turn to stand on" })
  const key = cleanKey(draft.key)
  if (!isKey(key)) throw new Rejected({ message: `"${draft.key}": a key is 1 to ${MAX_KEY_DEPTH} names joined by "/"` })
  const summary = draft.summary.trim()
  const body = draft.body.trim()
  if (!summary || !body) throw new Rejected({ message: `"${key}": a note needs a summary and a body` })
  if (utf8Bytes(body) > MAX_NOTE_BODY_BYTES)
    throw new Rejected({
      message: `"${key}": the body is longer than ${MAX_NOTE_BODY_BYTES / 1024} KiB; split it into linked notes`,
    })
  if (Array.from(summary).length > MAX_SUMMARY_CHARS)
    throw new Rejected({ message: `"${key}": the summary is longer than ${MAX_SUMMARY_CHARS} characters` })
  if (!draft.turnRefs.length) throw new Rejected({ message: `"${key}": turnRefs is empty` })
  const own = new Map(memoryEpoch(path).map((t) => [t.id as number, t.id]))
  const refs = [...new Set(draft.turnRefs)].map((ref) => {
    const id = own.get(ref)
    if (id === undefined) throw new Rejected({ message: `"${key}": turn #${ref} is not on this branch` })
    return id
  })
  let bodyHash: ObjectId
  try {
    bodyHash = hashUtf8(body)
  } catch {
    throw new Rejected({ message: `"${key}": the body is not well-formed text` })
  }
  const had = notes.get(key)
  const supersedes = had?.bodyHash === bodyHash ? had.supersedes : had?.bodyHash
  return {
    ops: [
      {
        op: "upsert",
        note: {
          key,
          summary,
          bodyHash,
          turnRefs: refs.sort((a, b) => a - b).slice(-MAX_TURN_REFS),
          updatedAtTurn: anchor.id,
          ...(supersedes && { supersedes }),
        },
      },
    ],
    bodies: new Map([[bodyHash, body]]),
  }
}

/** Retiring a note. The op stays on the node, so the key stays retired here even when an ancestor writes it later. */
export const planForget = (notes: Notes, rawKey: string): NotePlan => {
  const key = cleanKey(rawKey)
  if (!notes.has(key)) throw new Rejected({ message: `"${key}": no such note here` })
  return { ops: [{ op: "forget", key }], bodies: new Map() }
}

/** Keeps only body entries referenced by `noteHashes(ops)` so dropped/conflicting ops never leave orphan blobs. */
export const pruneNoteBodies = (
  ops: readonly NoteDeltaOp[],
  bodies: ReadonlyMap<ObjectId, string>,
): Map<ObjectId, string> => {
  const keep = new Set(noteHashes(ops))
  const pruned = new Map<ObjectId, string>()
  for (const [h, body] of bodies) {
    if (keep.has(h)) pruned.set(h, body)
  }
  return pruned
}

export const joinPlans = (plans: readonly NotePlan[]): NotePlan => {
  const ops = plans.reduce<readonly NoteDeltaOp[]>((had, p) => mergeNoteOps(had, p.ops), [])
  return {
    ops,
    bodies: pruneNoteBodies(ops, new Map(plans.flatMap((p) => [...p.bodies]))),
  }
}

const under = (key: string, prefix: string) => key === prefix || key.startsWith(`${prefix}/`)
/** Notes under a key prefix, whole names only: `人物/林` does not reach `人物/林晚`. */
export const notesUnder = (notes: Notes, rawPrefix = ""): NoteMeta[] => {
  const prefix = cleanKey(rawPrefix)
  return [...notes.values()].filter((n) => !prefix || under(n.key, prefix))
}

/** Notes that hold every term of `query` in their key, summary or body; `bodies` is batch-read only for notes that did not already match on key + summary. */
export const searchNotes = (
  notes: Notes,
  query: string,
  bodies: (hashes: readonly ObjectId[]) => ReadonlyMap<ObjectId, string>,
): NoteMeta[] => {
  const terms = searchTerms(query)
  if (!terms.length) return []
  const all = [...notes.values()]
  const matched = new Set<NoteMeta>()
  const pending: NoteMeta[] = []
  for (const n of all) {
    if (matchesTerms(foldAscii(`${n.key}\n${n.summary}`), terms)) matched.add(n)
    else pending.push(n)
  }
  if (pending.length) {
    const texts = bodies([...new Set(pending.map((n) => n.bodyHash))])
    for (const n of pending) {
      if (matchesTerms(foldAscii(`${n.key}\n${n.summary}\n${texts.get(n.bodyHash) ?? ""}`), terms)) {
        matched.add(n)
      }
    }
  }
  return all.filter((n) => matched.has(n)).reverse()
}
