// Dreaming: what a branch's notes are kept from, and what keeping them does. A node marked `dreamt` is how far the
// notes have been kept; the turns after it are the fresh ones. The calls are pipeline/stages/dreamer.ts.
import { Schema } from "effect"
import { prose, type Turn } from "../journal.ts"
import { Rejected } from "../rejected.ts"
import { tag } from "../request.ts"
import type { ObjectId } from "../storage.ts"
import { tokens } from "../tokens.ts"
import { MAX_EVIDENCE_BYTES, utf8Bytes } from "./evidence.ts"
import { noteDirectory } from "./notes-host.ts"
import { cleanKey, joinPlans, planForget, planUpsert, withoutTouched, type NotePlan, type Notes } from "./notes.ts"

/** Fresh prose, in estimated tokens, that starts a dream on its own. */
export const DREAM_AFTER_TOKENS = 8000
/** The most fresh prose one request carries in full: past it, the newest. */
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

const said = (t: Turn) => [t.input.text, t.input.note].filter((s) => s?.trim()).join("\n")
const turnTokens = (t: Turn) => tokens(said(t)) + tokens(prose(t))
export const freshTokens = (turns: readonly Turn[]) => turns.reduce((n, t) => n + turnTokens(t), 0)

/** The turns after the last one `kept` says the notes were kept to, those with any text. */
export const freshTurns = (path: readonly Turn[], kept: (t: Turn) => boolean = (t) => !!t.dreamt): readonly Turn[] =>
  path.slice(path.findLastIndex(kept) + 1).filter((t) => said(t).trim() || prose(t).trim())

/** The newest of `turns` within the request's ceiling, never none. */
export const newestTurns = (turns: readonly Turn[]): readonly Turn[] => {
  let from = turns.length - 1
  for (let sum = turnTokens(turns[from]); from > 0 && (sum += turnTokens(turns[from - 1])) <= MAX_DREAM_TOKENS; from--);
  return turns.slice(from)
}

const opening = (t: Turn) => {
  const line = Array.from((said(t) || prose(t)).replace(/\s+/g, " ").trim())
  return line.length > 60 ? `${line.slice(0, 60).join("")}…` : line.join("")
}
const whole = (t: Turn) => {
  const line = said(t)
  return `<turn id="${t.id}">\n${line ? `Player's line: ${line}\n\n` : ""}${prose(t)}\n</turn>`
}

/** The request's reference: the directory, the bodies that fit (last written first, each whole), and the fresh turns,
 *  in full or, when the transcript above already holds them, as the ids to cite. `open`: the notes it may rewrite. */
export const dreamReference = (
  fresh: readonly Turn[],
  notes: Notes,
  readBodies: (hashes: readonly ObjectId[]) => ReadonlyMap<ObjectId, string>,
  inTranscript: boolean,
): { readonly blocks: readonly string[]; readonly open: ReadonlySet<string> } => {
  const newest = [...notes.values()].reverse()
  const texts = readBodies(newest.map((n) => n.bodyHash))
  const open = new Set<string>()
  const bodies: string[] = []
  let room = MAX_EVIDENCE_BYTES
  for (const n of newest) {
    const body = `<note key=${JSON.stringify(n.key)}>\n${texts.get(n.bodyHash) ?? ""}\n</note>`
    const size = utf8Bytes(body) + 2
    if (size > room) continue
    room -= size
    open.add(n.key)
    bodies.push(body)
  }
  return {
    blocks: [
      ...(notes.size ? [tag("notes", noteDirectory(notes).join("\n"))] : []),
      ...(bodies.length ? [tag("note_bodies", bodies.join("\n\n"))] : []),
      inTranscript
        ? tag("turns", fresh.map((t) => `#${t.id} — ${opening(t)}`).join("\n"))
        : tag("turns", fresh.map(whole).join("\n\n")),
    ],
    open,
  }
}

/** What an answer does to the notes at the end of `path`. Each change is judged alone: one that cites a turn off the
 *  branch, or rewrites a note whose body it was not shown, is left out and said why. A note that changed since `before`
 *  is whoever changed it's. */
export const planDream = (
  path: readonly Turn[],
  { before, now, open }: { readonly before: Notes; readonly now: Notes; readonly open: ReadonlySet<string> },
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
  const { ops, bodies } = joinPlans([
    ...(out.forget ?? []).flatMap((key) => attempt(() => planForget(now, key))),
    ...(out.notes ?? []).flatMap((draft) =>
      attempt(() => {
        const key = cleanKey(draft.key)
        if (before.has(key) && !open.has(key)) throw new Rejected({ message: `"${key}": rewritten without its body` })
        return planUpsert(path, now, draft)
      }),
    ),
  ])
  return { ops: withoutTouched(ops, before, now), bodies, refused }
}
