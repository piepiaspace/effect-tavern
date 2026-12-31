// The history and notes a memory capability reads, as any app keeps them: turns with an id, the player's line, what the
// world told on the turn and the prose that followed; notes with their bodies. A story's turns and notes are the same with more on them (journal.ts
// `Turn`, context-engine/notes.ts).
import { Schema } from "effect"
import { Boundary } from "../card.ts"
import type { NoteMeta, Notes } from "../context-engine/notes.ts"
import { NodeId, ObjectId } from "../ids.ts"
import { prose as proseOf, type Turn } from "../journal.ts"
import { turnTranscript } from "../projection.ts"
import { hashUtf8 } from "../storage.ts"

export const Disclosures = Schema.Array(Schema.Struct({ id: Schema.String, layer: Schema.Number }))
export const ChronicleEntryJson = Schema.Struct({ text: Schema.String, turnRefs: Schema.Array(Schema.Int) })

export const TranscriptTurn = Schema.Struct({
  /** The turn's id: what a note cites (`turnRefs`) and what a store anchors on; increasing along the history. */
  id: Schema.Int,
  input: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
  /** What the world told on the turn in its creator's words (a game step's narrative, set-down facts): read before the
   *  prose, or alone as an interlude when there is none (projection.ts). */
  told: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Lore layers disclosed on this turn, as returned by lookup. */
  disclosures: Schema.optionalKey(Disclosures),
  /** Passage boundary opened on this turn (`chapter` retires prior verbatim text; `reset` clears prior memory). */
  boundary: Schema.optionalKey(Boundary),
  /** Chronological entries attached to this dream anchor turn. */
  chronicle: Schema.optionalKey(Schema.Array(ChronicleEntryJson)),
  prose: Schema.String,
})
export type TranscriptTurn = typeof TranscriptTurn.Type

/** A turn as a log node under `parent`. */
export const turnOf = (t: TranscriptTurn, parent: number | null): Turn => ({
  id: NodeId.make(t.id),
  parent: parent === null ? null : NodeId.make(parent),
  input: { text: t.input ?? "", ...(t.note !== undefined && { note: t.note }) },
  ...(t.told?.length && { pre: { patches: [], events: [], narrative: t.told } }),
  deliveries: [],
  read: t.disclosures ?? [],
  ...(t.boundary && { boundary: t.boundary }),
  ...(t.chronicle?.length && {
    chronicle: t.chronicle.map((e) => ({ text: e.text, turnRefs: e.turnRefs.map((id) => NodeId.make(id)) })),
  }),
  proseStatus: t.prose ? "generated" : "omitted",
  reply: t.prose ? [{ type: "text", text: t.prose }] : [],
  theaters: {},
})

/** A history as the branch of turns it is, each the child of the one before. */
export const branchOf = (turns: readonly TranscriptTurn[]): Turn[] =>
  turns.map((t, i) => turnOf(t, i ? turns[i - 1].id : null))

/** A story's turn as the history an outside caller would hand in. */
export const transcriptOf = (t: Turn): TranscriptTurn => {
  const told = turnTranscript(t).flatMap((u) => u.lines)
  return {
    id: t.id,
    input: t.input.text,
    ...(t.input.note !== undefined && { note: t.input.note }),
    ...(told.length && { told }),
    ...(t.read.length && { disclosures: t.read }),
    ...(t.boundary && { boundary: t.boundary }),
    ...(t.chronicle?.length && { chronicle: [...t.chronicle] }),
    prose: proseOf(t),
  }
}

/** A note in force: its key (a path of up to four names), a one-line summary, its body, and the turns it was learned
 *  from. */
export const NoteJson = Schema.Struct({
  key: Schema.String,
  summary: Schema.String,
  text: Schema.String,
  turnRefs: Schema.Array(Schema.Int),
  /** The turn it was last written at; its newest source when absent. */
  updatedAtTurn: Schema.optionalKey(Schema.Int),
})
export type NoteJson = typeof NoteJson.Type

/** Notes as a branch keeps them (by key, each body by its hash), and the bodies. */
export const notesOf = (notes: readonly NoteJson[]): { notes: Notes; bodies: Map<ObjectId, string> } => {
  const bodies = new Map<ObjectId, string>()
  const kept = new Map<string, NoteMeta>()
  for (const n of notes) {
    const bodyHash = hashUtf8(n.text)
    bodies.set(bodyHash, n.text)
    const turnRefs = n.turnRefs.map((id) => NodeId.make(id))
    kept.set(n.key, {
      key: n.key,
      summary: n.summary,
      bodyHash,
      turnRefs,
      updatedAtTurn: NodeId.make(n.updatedAtTurn ?? Math.max(0, ...n.turnRefs)),
    })
  }
  return { notes: kept, bodies }
}

/** Notes in force with their bodies, as an outside caller reads them; a note whose body is missing is left out. */
export const notesJson = (notes: Notes, bodies: { readonly get: (hash: ObjectId) => string | undefined }): NoteJson[] =>
  [...notes.values()].flatMap((n) => {
    const text = bodies.get(n.bodyHash)
    return text === undefined
      ? []
      : [{ key: n.key, summary: n.summary, text, turnRefs: [...n.turnRefs], updatedAtTurn: n.updatedAtTurn }]
  })

/** One change to the notes: a note written (its body named by hash) or a key retired. Built in a pure call, as every
 *  stage's output schema is, so the SDK's prompt compiler, which reads none of them, ships without them. */
export const NoteOpJson = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      op: Schema.Literal("upsert"),
      note: Schema.Struct({
        key: Schema.String,
        summary: Schema.String,
        bodyHash: ObjectId,
        turnRefs: Schema.Array(NodeId),
        updatedAtTurn: NodeId,
        supersedes: Schema.optionalKey(ObjectId),
      }),
    }),
    Schema.Struct({ op: Schema.Literal("forget"), key: Schema.String }),
  ]))()
export type NoteOpJson = typeof NoteOpJson.Type
