// Dreaming: what a branch's notes are kept from, and what keeping them does. A node marked `dreamt` is how far the
// notes have been kept; the turns after it are the fresh ones. The calls are post-turn.ts `keepNotes`, started by
// pipeline/stages/dreamer.ts.
import { Schema } from "effect"
import { textOf, type Turn } from "../journal.ts"
import { turnTranscript } from "../projection.ts"
import { Rejected } from "../rejected.ts"
import { tag, worldInterlude } from "../request.ts"
import type { ObjectId } from "../storage.ts"
import { MAX_EVIDENCE_BYTES, utf8Bytes } from "./evidence.ts"
import { DREAM_HOST_TS_DECLARATION } from "./prompts.ts"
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
})

export type DreamOutput = typeof DreamOutput.Type

/** The first of a dream's two answers (prompts.ts `DREAM_PICK`). */
export const DreamPick = Schema.Struct({ inspect: Schema.Array(Schema.String) })

export const HandoffOutput = Schema.Struct({ handoff: Schema.String })
export type HandoffOutput = typeof HandoffOutput.Type

// A turn as the model transcript reads it (projection.ts): the player's line only beside the prose that answered it,
// and what the world's steps told in their creator's words; a purely internal step is nothing here.
const said = (t: Turn) => [t.input.text, t.input.note].filter((s) => s?.trim()).join("\n")
export const hasTurnText = (t: Turn): boolean => turnTranscript(t).length > 0
const turnTokens = (t: Turn) => turnTranscript(t).reduce((n, u) => n + u.tokens, 0)
export const freshTokens = (turns: readonly Turn[]) => turns.reduce((n, t) => n + turnTokens(t), 0)

/** The turns after the last one `kept` says the notes were kept to, those with any text. */
export const freshTurns = (path: readonly Turn[], kept: (t: Turn) => boolean = (t) => !!t.dreamt): readonly Turn[] =>
  path.slice(path.findLastIndex(kept) + 1).filter(hasTurnText)

/** Cover a prefix without skipping turns. An oversized first turn travels alone and whole. */
export const oldestTurns = (turns: readonly Turn[]): readonly Turn[] => {
  let sum = 0
  const end = turns.findIndex((turn) => (sum += turnTokens(turn)) > MAX_DREAM_TOKENS)
  return end === -1 ? turns : turns.slice(0, Math.max(1, end))
}

/** The newest of `turns` within the request's ceiling, never none. */
export const newestTurns = (turns: readonly Turn[]): readonly Turn[] => {
  let from = turns.length - 1
  for (let sum = turnTokens(turns[from]); from > 0 && (sum += turnTokens(turns[from - 1])) <= MAX_DREAM_TOKENS; from--);
  return turns.slice(from)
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
    codeMode = false,
  }: {
    readonly state?: string | undefined
    readonly derived?: Readonly<Record<string, unknown>> | undefined
    readonly bodies?: string | undefined
    readonly codeMode?: boolean
  } = {},
): readonly string[] => [
  ...(state ? [tag("state", state)] : []),
  ...(!codeMode && derived && Object.keys(derived).length ? [tag("derived", JSON.stringify(derived))] : []),
  notes.size === 0
    ? '<notes count="0" complete="true" />'
    : `<notes count="${notes.size}" complete="${!codeMode || notes.size <= MAX_LISTED_NOTES}">\n${noteDirectory(notes, { grouped: codeMode }).join("\n")}\n</notes>`,
  ...(bodies ? [bodies] : []),
  tag("turns", fresh.map(whole).join("\n\n")),
  ...(codeMode ? [tag("host_api", DREAM_HOST_TS_DECLARATION)] : []),
]

/** The handoff request's reference: the window's earlier handoff, when it has one, and its turns in full. */
export const handoffReference = (turns: readonly Turn[], priorHandoff?: string): readonly string[] => [
  ...(priorHandoff?.trim() ? [tag("story_summary", priorHandoff.trim())] : []),
  tag("turns", turns.map(whole).join("\n\n")),
]

/** What an answer does to the notes at the end of `path`. Each change is judged alone: one that cites a turn off the
 *  branch, or rewrites a note it did not `read` whole, is left out and said why. A note that changed since `before` is
 *  whoever changed it's. */
export const planDream = (
  path: readonly Turn[],
  { before, now, read }: { readonly before: Notes; readonly now: Notes; readonly read: ReadonlySet<string> },
  out: typeof DreamOutput.Type,
): NotePlan & { readonly refused: readonly string[] } => {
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
  const ops = withoutTouched(joined.ops, before, now)
  return { ops, bodies: pruneNoteBodies(ops, joined.bodies), refused }
}

/** Shared commit validator for both sandbox and 0-tool `calls.obj` dream runs: refuses partial invalid writes. */
export const validateDreamCommit = (
  path: readonly Turn[],
  notes: Notes,
  read: ReadonlySet<string>,
  value: DreamOutput,
): { readonly ok: true; readonly value: DreamOutput } | { readonly ok: false; readonly message: string } => {
  const { refused } = planDream(path, { before: notes, now: notes, read }, value)
  return refused.length ? { ok: false, message: refused.join("\n") } : { ok: true, value }
}
