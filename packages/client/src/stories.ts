// The stories as the left card and the manager (side.tsx) arrange them: starred first, the open one kept in view on
// the card's four rows; the manager's search over the title here and over the turns on the server (its hits by
// story id), the quick picks of the cleanup (#75), the preview a row carries. Pure over the rows the wire holds.
import type { CardView, Persona, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { personaLabel } from "@effect-tavern/runtime/src/card.ts"
import { t } from "./i18n.ts"
import { titleOf } from "./text-attachments.ts"

/** A search hit as the server answers it (server data.ts `Hit`): the earliest turn on the head's line whose player
 *  line, note or prose holds the query (turn 0 is the greeting), a snippet of that field, and how many nodes hit. */
export type { Hit } from "@effect-tavern/runtime/src/library.ts"
import type { Hit } from "@effect-tavern/runtime/src/library.ts"

/** ASCII case folded, as the server's search folds (SQLite's lower()): the title here and the turns there match
 *  the same way, and a fold never moves an index (JS's toLowerCase can lengthen a string: İ becomes two units). */
export const fold = (s: string): string => s.replace(/[A-Z]+/g, (m) => m.toLowerCase())
const pad = (n: number): string => String(n).padStart(2, "0")
/** Standard `YYYY/MM/DD` date, with `HH:mm:ss` when touched within the last 24 hours. */
export const ago = (at: number, now = Date.now()): string => {
  const d = new Date(at)
  const day = `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`
  return Math.abs(now - at) < 864e5 ? `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : day
}
/** Starred first; within each, the listing's own order (newest first). */
export const ranked = <R extends Pick<StoryRow, "starred">>(rows: readonly R[]): R[] =>
  [...rows].sort((a, b) => Number(b.starred) - Number(a.starred))
/** The sidebar's rows (#117): starred first, then the most recently touched first, whatever order the listing came in. */
export const arranged = <R extends Pick<StoryRow, "starred" | "updated">>(rows: readonly R[]): R[] =>
  [...rows].sort((a, b) => Number(b.starred) - Number(a.starred) || b.updated - a.updated)
/** The story most recently touched among `rows`: what a card picked on the shelf opens on. */
export const latestOf = (rows: readonly StoryRow[]): StoryRow | undefined =>
  rows.reduce<StoryRow | undefined>((best, s) => (!best || s.updated > best.updated ? s : best), undefined)
/** A matching open story on the focused card. */
export const openOn = (
  lib: { current: number | null; stories: readonly StoryRow[] } | null,
  card: string | null,
): StoryRow | undefined => lib?.stories.find((s) => s.id === lib.current && s.card === card)

export const personaDisplayName = (p: Pick<Persona, "name" | "text">): string =>
  personaLabel(p) || t("settings.unnamedPersona")

export const canPickPersona = (view: CardView | null, card: string | null): boolean => !!view && view.id === card

/** The server resolves the persona for the current story or card page, including a following story’s snapshot. */
export const personaLine = (people: readonly Persona[], view: CardView | null, card: string | null): string => {
  if (!view || view.id !== card) return t("side.noPersona")
  const picked = people.find((p) => p.id === view.persona)
  if (picked) return personaDisplayName(picked)
  return (view.personaChoice === "follow" && view.cardPersonaLabel) || t("side.noPersona")
}

export const busyOn = (rows: readonly StoryRow[], card: string): boolean =>
  rows.some((s) => s.card === card && s.busy !== null)
export const busyElsewhere = (rows: readonly StoryRow[], card: string | null): boolean =>
  rows.some((s) => s.card !== card && s.busy !== null)
/** The left card's rows: the first `n` of the ranked list, and the open story among them whatever its rank (it takes
 *  the last place), so the row on the tint is never below the cut. */
export const shown = (rows: readonly StoryRow[], current: number | null | undefined, n = 4): StoryRow[] => {
  const all = ranked(rows)
  const top = all.slice(0, n)
  if (all.length > n && current != null && !top.some((s) => s.id === current)) {
    const open = all.find((s) => s.id === current)
    if (open) top[n - 1] = open
  }
  return top
}

/** What a row previews: the last turn's line, or its note marked as one, or nothing (an opening alone). */
export const preview = (row: Pick<StoryRow, "last">): string | null => {
  if (!row.last) return null
  const text = row.last.text.trim()
  if (text) return text
  const note = row.last.note?.trim()
  return note
    ? t("stories.notePreview", { note })
    : row.last.invoke?.length
      ? t("stories.invocationPreview", { n: row.last.invoke.length })
      : row.last.attachments?.length
        ? titleOf(row.last.attachments[0])
        : (row.last.refs?.[0]?.label ?? null)
}
/** What a row is called before any wording for "it has no name": the player's title, else, for a conversation, the
 *  first line of what opened it (the same name however long it grows). */
export const called = (row: Pick<StoryRow, "title"> & { readonly first?: StoryRow["last"] }): string | null =>
  row.title ?? (row.first ? (preview({ last: row.first })?.split("\n", 1)[0] ?? null) : null)
/** Whether a row stays under the search: no search, the name it is listed by holds the query, or the server's hits
 *  name it. */
export const matches = (
  row: Pick<StoryRow, "id" | "title"> & { readonly first?: StoryRow["last"] },
  q: string,
  hits: ReadonlyMap<number, Hit>,
): boolean => {
  const t = fold(q.trim())
  return !t || fold(called(row) ?? "").includes(t) || hits.has(row.id)
}
/** `text` cut at every `q` (ASCII folded), or at every one of several words (the shelf's plain terms, query.ts), each
 *  cut marked as a hit, for a `<mark>`; no query, the text whole. Of hits at one place the longest word wins. */
export const pieces = (text: string, q: string | readonly string[]): { text: string; hit: boolean }[] => {
  const words = (typeof q === "string" ? [q] : q).map((w) => fold(w.trim())).filter(Boolean)
  if (!words.length) return [{ text, hit: false }]
  const out: { text: string; hit: boolean }[] = []
  const lower = fold(text)
  // where each word is next, looked for again only once the cut has passed it; Infinity: nowhere further on
  const next = words.map(() => -1)
  let at = 0
  for (;;) {
    let i = Infinity
    let n = 0
    for (let k = 0; k < words.length; k++) {
      const w = words[k]
      if (next[k] < at) {
        const j = lower.indexOf(w, at)
        next[k] = j < 0 ? Infinity : j
      }
      if (next[k] < i || (next[k] === i && w.length > n)) [i, n] = [next[k], w.length]
    }
    if (i === Infinity) break
    if (i > at) out.push({ text: text.slice(at, i), hit: false })
    out.push({ text: text.slice(i, i + n), hit: true })
    at = i + n
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false })
  return out
}
/** The cleanup's quick picks: a story with only its opening, and one never named nor starred (the discarded start). */
export const empty = (row: StoryRow): boolean => row.turns === 0
export const unnamed = (row: StoryRow): boolean => row.title === null && !row.starred
/** A hit's place: the greeting, or the turn by number. */
export const turnLabel = (hit: Hit): string =>
  hit.turn === 0 ? t("stories.opening") : t("common.turnN", { n: hit.turn })
export const kindLabel = (kind: Hit["kind"]): string =>
  kind === "input"
    ? t("stories.kindInput")
    : kind === "note"
      ? t("stories.kindNote")
      : kind === "reply"
        ? t("stories.kindReply")
        : t("stories.kindTold")
