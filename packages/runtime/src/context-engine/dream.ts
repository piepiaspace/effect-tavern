// Dreaming: what a branch's notes are kept from, and what keeping them does. A node marked `dreamt` is how far the
// notes have been kept; the turns after it are the fresh ones. The calls are post-turn.ts `keepNotes`, started by
// pipeline/stages/dreamer.ts.
import { Schema } from "effect"
import { NodeId } from "../ids.ts"
import { textOf, type Turn } from "../journal.ts"
import { memoryEpoch } from "../epoch.ts"
import { turnTranscript } from "../projection.ts"
import { Rejected } from "../rejected.ts"
import { tag, worldInterlude } from "../request.ts"
import type { ObjectId } from "../storage.ts"
import type { ChronicleEntry } from "./chronicle.ts"
import { MAX_EVIDENCE_BYTES, utf8Bytes } from "./evidence.ts"
import { MAX_LISTED_NOTES, noteDirectory } from "./notes-host.ts"
import {
  cleanKey,
  joinPlans,
  planForget,
  planUpsert,
  pruneNoteBodies,
  withoutTouched,
  type NotePlan,
  type Notes,
} from "./notes.ts"

/** Fresh prose, in estimated tokens, that starts a dream on its own: a scene or two, not a few lines of talk. */
export const DREAM_AFTER_TOKENS = 16000
/** Ceiling for a contiguous slice of fresh prose. */
const MAX_DREAM_TOKENS = 32000

export const DreamOutput = Schema.Struct({
  notes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        summary: Schema.String,
        body: Schema.String,
        turnRefs: Schema.Array(Schema.Number),
      }),
    ),
  ),
  forget: Schema.optionalKey(Schema.Array(Schema.String)),
  chronicle: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        text: Schema.String,
        turnRefs: Schema.Array(Schema.Number),
      }),
    ),
  ),
})

export type DreamOutput = typeof DreamOutput.Type

/** The first of a dream's two answers (prompts.ts `DREAM_PICK`). */
export const DreamPick = Schema.Struct({ inspect: Schema.Array(Schema.String) })

// A turn as the model transcript reads it (projection.ts): only the player's actual spoken line beside the prose that
// answered it — never off-stage director notes (`input.note`) or automatic `Passage.note`.
const said = (t: Turn) => t.input.text.trim()
const hasTurnText = (t: Turn): boolean => turnTranscript(t).length > 0
const turnTokens = (t: Turn) => turnTranscript(t).reduce((n, u) => n + u.tokens, 0)
export const freshTokens = (turns: readonly Turn[]) => turns.reduce((n, t) => n + turnTokens(t), 0)

/** The turns after the last one `kept` says the notes were kept to, those with any text. What a reset left unkept stays
 *  so: it is never read beside the turns that no longer remember it. */
export const freshTurns = (path: readonly Turn[], kept: (t: Turn) => boolean = (t) => !!t.dreamt): readonly Turn[] => {
  const own = memoryEpoch(path)
  return own.slice(own.findLastIndex(kept) + 1).filter(hasTurnText)
}

/** Cover a prefix without skipping turns. An oversized first turn travels alone and whole. */
export const oldestTurns = (turns: readonly Turn[]): readonly Turn[] => {
  let sum = 0
  const end = turns.findIndex((turn) => (sum += turnTokens(turn)) > MAX_DREAM_TOKENS)
  return end === -1 ? turns : turns.slice(0, Math.max(1, end))
}

const whole = (t: Turn) => {
  const line = said(t)
  const body = turnTranscript(t).flatMap((u) =>
    u.kind === "fragment"
      ? [worldInterlude(u.lines)]
      : [
          ...(line ? [`Player's line: ${line}`] : []),
          ...(u.lines.length ? [worldInterlude(u.lines)] : []),
          textOf(u.assistant),
        ],
  )
  return `<turn id="${t.id}">\n${body.join("\n\n")}\n</turn>`
}

const noteBlock = (key: string, body: string) => `<note key=${JSON.stringify(key)}>\n${body}\n</note>`

/** The bodies of the notes `keys` name, in that order, each whole and together within the evidence budget; `shown`:
 *  the keys they are, the notes the dream may rewrite. A key with no note is passed over. */
export const noteBodies = (
  keys: readonly string[],
  notes: Notes,
  readBodies: (hashes: readonly ObjectId[]) => ReadonlyMap<ObjectId, string>,
): { readonly block?: string; readonly shown: ReadonlySet<string> } => {
  const found = [...new Set(keys.map(cleanKey))].flatMap((k) => notes.get(k) ?? [])
  const texts = readBodies(found.map((n) => n.bodyHash))
  const shown = new Set<string>()
  const blocks: string[] = []
  let room = MAX_EVIDENCE_BYTES
  for (const n of found) {
    const block = noteBlock(n.key, texts.get(n.bodyHash) ?? "")
    const size = utf8Bytes(block) + 2
    if (size > room) continue
    room -= size
    shown.add(n.key)
    blocks.push(block)
  }
  return { ...(blocks.length && { block: tag("note_bodies", blocks.join("\n\n")) }), shown }
}

/** A dream's reference: what the state already tracks, the directory, the bodies it is shown (none in the sandbox: it
 *  reads them), the fresh turns in full, and in the sandbox the host it reads with. */
export const dreamReference = (
  fresh: readonly Turn[],
  notes: Notes,
  {
    state,
    derived,
    bodies,
    hostApi,
  }: {
    readonly state?: string | undefined
    readonly derived?: Readonly<Record<string, unknown>> | undefined
    readonly bodies?: string | undefined
    readonly hostApi?: string
  } = {},
): readonly string[] => [
  ...(state ? [tag("state", state)] : []),
  ...(!hostApi && derived && Object.keys(derived).length ? [tag("derived", JSON.stringify(derived))] : []),
  notes.size === 0
    ? '<notes count="0" complete="true" />'
    : `<notes count="${notes.size}" complete="${!hostApi || notes.size <= MAX_LISTED_NOTES}">\n${noteDirectory(notes, { grouped: !!hostApi }).join("\n")}\n</notes>`,
  ...(bodies ? [bodies] : []),
  tag("turns", fresh.map(whole).join("\n\n")),
  ...(hostApi ? [tag("host_api", hostApi)] : []),
]

const planChronicle = (
  fresh: readonly Turn[],
  drafts: DreamOutput["chronicle"],
): { readonly chronicle: readonly ChronicleEntry[]; readonly refused: readonly string[] } => {
  if (!drafts?.length) return { chronicle: [], refused: [] }
  const order = new Map<number, number>(fresh.map((t, i) => [t.id, i]))
  const chronicle: ChronicleEntry[] = []
  const refused: string[] = []
  for (const draft of drafts) {
    const text = draft.text.trim()
    if (!text) {
      refused.push("chronicle: empty text")
      continue
    }
    if (!draft.turnRefs.length) {
      refused.push("chronicle: must cite at least one turn from <turns>")
      continue
    }
    let bad: number | undefined
    const seen = new Set<number>()
    for (const ref of draft.turnRefs) {
      if (!Number.isInteger(ref) || !order.has(ref)) {
        bad = ref
        break
      }
      seen.add(ref)
    }
    if (bad !== undefined) {
      refused.push(`chronicle: turn #${bad} is not in this dream slice`)
      continue
    }
    const turnRefs = [...seen].sort((a, b) => order.get(a)! - order.get(b)!).map((id) => NodeId.make(id))
    chronicle.push({ text, turnRefs })
  }
  // told in the order it came about, whatever order it was answered in: by the turn an entry was complete, then begun
  const at = (id: NodeId | undefined) => order.get(id!)!
  chronicle.sort((a, b) => at(a.turnRefs.at(-1)) - at(b.turnRefs.at(-1)) || at(a.turnRefs[0]) - at(b.turnRefs[0]))
  return { chronicle, refused }
}

/** What an answer does to the notes and chronicle at the end of `path`. Note changes are all or none: if any `forget`
 *  or `notes` draft is refused (invalid turnRef, missing key, or rewriting a note not read whole), the whole notes
 *  batch is dropped so a failed merge cannot delete an old note alone. Chronicle entries are validated independently. */
export const planDream = (
  path: readonly Turn[],
  {
    before,
    now,
    read,
    fresh,
  }: {
    readonly before: Notes
    readonly now: Notes
    readonly read: ReadonlySet<string>
    readonly fresh?: readonly Turn[]
  },
  out: typeof DreamOutput.Type,
): NotePlan & {
  readonly chronicle: readonly ChronicleEntry[]
  readonly refused: readonly string[]
  /** Whether a note change is among the refused, not only chronicle entries. */
  readonly notesRefused: boolean
} => {
  const refused: string[] = []
  const attempt = (plan: () => NotePlan): NotePlan[] => {
    try {
      return [plan()]
    } catch (cause) {
      if (!(cause instanceof Rejected)) throw cause
      refused.push(cause.message)
      return []
    }
  }
  const joined = joinPlans([
    ...(out.forget ?? []).flatMap((key) => attempt(() => planForget(now, key))),
    ...(out.notes ?? []).flatMap((draft) =>
      attempt(() => {
        const key = cleanKey(draft.key)
        if (before.has(key) && !read.has(key))
          throw new Rejected({ message: `"${key}": rewritten without reading it whole first` })
        return planUpsert(path, now, draft)
      }),
    ),
  ])
  const notesRefused = refused.length > 0
  const ops = notesRefused ? [] : withoutTouched(joined.ops, before, now)
  const chron = planChronicle(fresh ?? path, out.chronicle)
  return {
    ops,
    bodies: notesRefused ? new Map<ObjectId, string>() : pruneNoteBodies(ops, joined.bodies),
    chronicle: chron.chronicle,
    refused: [...refused, ...chron.refused],
    notesRefused,
  }
}

/** Shared commit validator for both sandbox and 0-tool `calls.obj` dream runs. Notes and chronicle stand or fall apart:
 *  a valid chronicle entry survives refused note drafts, and note changes that all hold survive a refused entry. With
 *  neither, the answer is refused: note changes are taken all or none. */
export const validateDreamCommit = (
  path: readonly Turn[],
  notes: Notes,
  read: ReadonlySet<string>,
  value: DreamOutput,
  fresh?: readonly Turn[],
): { readonly ok: true; readonly value: DreamOutput } | { readonly ok: false; readonly message: string } => {
  const plan = planDream(path, { before: notes, now: notes, read, fresh }, value)
  const stands = plan.chronicle.length > 0 || (plan.ops.length > 0 && !plan.notesRefused)
  return plan.refused.length && !stands ? { ok: false, message: plan.refused.join("\n") } : { ok: true, value }
}
