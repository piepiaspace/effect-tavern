// What a draft comes to, read before it is opened (#377): for an edit, what each part of the card gains and loses; for a
// new card, what it is made of. Facts only, counted from the draft as the server shows it (`DraftView`): how many, which
// entries, how long. An opening or a passage has no id, so one is set against another only where both lists hold one of
// its title; the rest stand as they were and as they would be, never matched by guess. Pure data: draft-review.tsx says it.
import { sameValue } from "@effect-tavern/runtime/src/same.ts"
import { pointerToTokens } from "@effect-tavern/runtime/src/state-meta.ts"
import type { LoreEntry } from "@effect-tavern/runtime/src/card.ts"
import type { Change } from "./chat-diff.tsx"
import { loreShelf } from "./manuscript.ts"
import type { PromptShelf } from "./pack.ts"

type Rec = Readonly<Record<string, unknown>>
type Path = readonly string[]
const rec = (v: unknown): Rec => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {})
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : [])
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "")
const sum = (ns: readonly number[]) => ns.reduce((a, b) => a + b, 0)

/** The parts of a card whose entries have an id of their own, and where the card keeps them. */
const ENTRIES = {
  fiction: ["fiction"],
  lore: ["lore"],
  theaters: ["theaters"],
  storybook: ["storybook", "knots"],
  views: ["views"],
  lexicon: ["lexicon"],
  catalogs: ["catalogs"],
} as const satisfies Record<string, Path>
/** The parts whose entries have none: a change of one is the whole list, before and after. */
const PIECES = ["greetings", "passages"] as const
export type EntryPart = keyof typeof ENTRIES
export type PiecePart = (typeof PIECES)[number]
const entryParts = Object.keys(ENTRIES) as EntryPart[]

// ───────── Lengths ─────────

/** Where an entry keeps what it says; a view's is its source. */
const BODY: readonly string[] = ["text", "note", "layers", "brief", "html", "css", "script"]
const length = (v: unknown): number =>
  typeof v === "string" ? v.length : sum(list(v).map((x) => (typeof x === "string" ? x.length : 0)))
const charsOf = (entry: unknown): number =>
  sum(BODY.map((key) => length(rec(entry)[key]))) + sum(list(rec(entry)["sections"]).map(charsOf))
/** The length of `value` as it counts in the entry that holds it at `path`. */
const charsAt = ([key, ...rest]: Path, value: unknown): number =>
  key === undefined
    ? charsOf(value)
    : key === "sections"
      ? rest.length
        ? charsAt(rest.slice(1), value)
        : sum(list(value).map(charsOf))
      : !rest.length && BODY.includes(key)
        ? length(value)
        : 0

// ───────── An edit ─────────

export interface Entry {
  readonly name: string
  readonly chars: number
}
export interface Resized {
  readonly name: string
  readonly from: number
  readonly to: number
}
export interface EntryChanges {
  readonly part: EntryPart
  readonly added: number
  readonly changed: number
  readonly reordered: boolean
  readonly removed: readonly Entry[]
  /** The entries that would say less than they do, the one that loses most first. */
  readonly shorter: readonly Resized[]
}
/** An opening or a passage: its title or its note's first line, where it has one, and its place in its list. */
export interface Piece {
  readonly name?: string
  readonly nth: number
  readonly chars: number
}
export interface PieceChanges {
  readonly part: PiecePart
  readonly from: number
  readonly to: number
  /** How many stand in both lists word for word. */
  readonly same: number
  readonly titled: readonly Resized[]
  readonly before: readonly Piece[]
  readonly after: readonly Piece[]
}
export interface FieldChange {
  /** The card's own key for it. */
  readonly field: string
  readonly did: "added" | "changed" | "removed"
  /** Its length then and now, for one that is prose. */
  readonly size?: { readonly from: number; readonly to: number }
}
export interface EditOverview {
  readonly pieces: readonly PieceChanges[]
  readonly entries: readonly EntryChanges[]
  readonly fields: readonly FieldChange[]
  /** What the card's prose gains, in characters; negative when it loses. A view's source is not prose. */
  readonly chars: number
}

const under = (path: Path, at: Path) => at.every((key, i) => path[i] === key)
const dig = (value: unknown, path: Path): unknown => path.reduce((v, key) => rec(v)[key], value)
/** What the changes do to the list at `at`, each as the place inside it that it touches: the list whole, when the change
 *  is of something around it. */
const within = (changes: readonly Change[], at: Path): { path: Path; from: unknown; to: unknown }[] =>
  changes.flatMap(({ path, from, to }) => {
    const own = pointerToTokens(path)
    if (under(own, at)) return [{ path: own.slice(at.length), from, to }]
    if (!under(at, own)) return []
    const rest = at.slice(own.length)
    return [{ path: [], from: dig(from, rest), to: dig(to, rest) }]
  })

/** An id is opaque: it is itself to the letter, spaces and all. Only a name to show is trimmed. */
const idOf = (entry: unknown): string => {
  const { id } = rec(entry)
  return typeof id === "string" ? id : ""
}
const nameOf = (entry: unknown): string => {
  const e = rec(entry)
  return str(e["title"]) || str(e["label"]) || str(e["id"]) || idOf(entry)
}

const entryChanges = (part: EntryPart, changes: readonly Change[], card: unknown) => {
  const now = new Map(list(dig(card, ENTRIES[part])).map((entry) => [idOf(entry), entry]))
  const removed: Entry[] = []
  const resized = new Map<string, Resized>()
  let added = 0
  let reordered = false
  let chars = 0
  const put = (id: string, from: unknown, to: unknown) => {
    chars += charsOf(to) - charsOf(from)
    if (from === undefined) added++
    else if (to === undefined) removed.push({ name: nameOf(from) || id, chars: charsOf(from) })
    else if (!sameValue(from, to)) resized.set(id, { name: nameOf(to) || id, from: charsOf(from), to: charsOf(to) })
  }
  for (const { path, from, to } of within(changes, ENTRIES[part])) {
    const [id, ...inner] = path
    if (id === undefined) {
      // a list of ids is the order alone
      if ([...list(from), ...list(to)].some((entry) => typeof entry === "string")) reordered = true
      else {
        const [was, is] = [from, to].map((v) => new Map(list(v).map((entry) => [idOf(entry), entry])))
        for (const key of new Set([...was.keys(), ...is.keys()])) put(key, was.get(key), is.get(key))
      }
    } else if (!inner.length) put(id, from, to)
    else {
      // the entry stands on the card as it would be: what it was is that less what its changes put in
      const entry = now.get(id)
      const grown = charsAt(inner, to) - charsAt(inner, from)
      const kept = resized.get(id) ?? { name: nameOf(entry) || id, from: charsOf(entry), to: charsOf(entry) }
      resized.set(id, { ...kept, from: kept.from - grown })
      chars += grown
    }
  }
  const shorter = [...resized.values()].filter((e) => e.to < e.from).sort((a, b) => b.from - b.to - (a.from - a.to))
  const touched = added || removed.length || resized.size || reordered
  return touched ? { chars, row: { part, added, changed: resized.size, reordered, removed, shorter } } : undefined
}

const pieceOf = (v: unknown, i: number): Piece => {
  const name = str(rec(v)["title"]) || str(rec(v)["note"]).split("\n")[0]
  return { ...(name && { name }), nth: i + 1, chars: charsOf(v) }
}
const pieceChanges = (part: PiecePart, changes: readonly Change[]) => {
  const [whole] = within(changes, [part])
  if (!whole) return undefined
  const [was, is] = [list(whole.from), list(whole.to)]
  const taken = new Set<number>()
  const rest = was.flatMap((v, i) => {
    const twin = is.findIndex((other, j) => !taken.has(j) && sameValue(v, other))
    if (twin < 0) return [i]
    taken.add(twin)
    return []
  })
  const only = (pieces: readonly unknown[], title: string) => {
    const at = pieces.flatMap((v, i) => (str(rec(v)["title"]) === title ? [i] : []))
    return at.length === 1 ? at[0] : undefined
  }
  const titled: Resized[] = []
  const before: Piece[] = []
  for (const i of rest) {
    const title = str(rec(was[i])["title"])
    const twin = title && only(was, title) !== undefined ? only(is, title) : undefined
    if (twin === undefined || taken.has(twin)) before.push(pieceOf(was[i], i))
    else {
      taken.add(twin)
      titled.push({ name: title, from: charsOf(was[i]), to: charsOf(is[twin]) })
    }
  }
  const after = is.flatMap((v, i) => (taken.has(i) ? [] : [pieceOf(v, i)]))
  const chars = sum(is.map(charsOf)) - sum(was.map(charsOf))
  return {
    chars,
    row: { part, from: was.length, to: is.length, same: was.length - rest.length, titled, before, after },
  }
}

/** The fields outside the lists that are prose. */
const PROSE_FIELDS: Readonly<Record<string, (path: Path, value: unknown) => number>> = {
  persona: charsAt,
  guard: (_, value) => length(value),
}
const fieldChanges = (changes: readonly Change[], card: unknown): FieldChange[] => {
  const fields = new Map<string, FieldChange>()
  for (const { path, from, to } of changes) {
    const [field, ...inner] = pointerToTokens(path)
    if (field === undefined || Object.hasOwn(ENTRIES, field) || PIECES.some((part) => part === field)) continue
    const did = inner.length ? "changed" : from === undefined ? "added" : to === undefined ? "removed" : "changed"
    const count = PROSE_FIELDS[field]
    const now = count?.([], rec(card)[field]) ?? 0
    const was = fields.get(field)?.size?.from ?? now
    const size = count && { from: was + count(inner, from) - count(inner, to), to: now }
    fields.set(field, { field, did, ...(size && size.from !== size.to && { size }) })
  }
  return [...fields.values()]
}

/** An edit's changes by the part of the card they fall in; `card` is the card as the draft would leave it. */
export const editOverview = (changes: readonly Change[], card: unknown): EditOverview => {
  const pieces = PIECES.flatMap((part) => pieceChanges(part, changes) ?? [])
  const entries = entryParts.flatMap((part) => entryChanges(part, changes, card) ?? [])
  const fields = fieldChanges(changes, card)
  return {
    pieces: pieces.map((p) => p.row),
    entries: entries.map((e) => e.row),
    fields,
    chars:
      sum(pieces.map((p) => p.chars)) +
      sum(entries.map((e) => (e.row.part === "views" ? 0 : e.chars))) +
      sum(fields.map((f) => (f.size ? f.size.to - f.size.from : 0))),
  }
}

/** What an edit takes away, each a count of its own; absent when it takes nothing. */
export interface Loss {
  readonly greetings: number
  readonly passages: number
  readonly entries: number
  readonly fields: readonly string[]
  /** What stays and says less than it did: entries by their id, openings and passages by a title of their own, prose
   *  fields. What another part gains does not make up for it. */
  readonly shortened: number
  /** The card's prose as a whole, when it ends up shorter. */
  readonly chars: number
}
export const lossOf = (o: EditOverview): Loss | undefined => {
  const fewer = (part: PiecePart) => sum(o.pieces.map((p) => (p.part === part ? Math.max(0, p.from - p.to) : 0)))
  const loss: Loss = {
    greetings: fewer("greetings"),
    passages: fewer("passages"),
    entries: sum(o.entries.map((e) => e.removed.length)),
    fields: o.fields.filter((f) => f.did === "removed").map((f) => f.field),
    shortened:
      sum(o.entries.map((e) => e.shorter.length)) +
      sum(o.pieces.map((p) => p.titled.filter((r) => r.to < r.from).length)) +
      o.fields.filter((f) => f.did !== "removed" && f.size && f.size.to < f.size.from).length,
    chars: Math.max(0, -o.chars),
  }
  return loss.greetings || loss.passages || loss.entries || loss.fields.length || loss.shortened || loss.chars
    ? loss
    : undefined
}

// ───────── A new card ─────────

export interface PartOutline {
  readonly part: EntryPart | "passages" | "state"
  readonly count: number
  readonly chars: number
}
export interface CardOutline {
  readonly greetings: readonly Piece[]
  /** How many lore entries stand on each of the workshop's shelves. */
  readonly lore: Readonly<Record<PromptShelf, number>>
  /** The parts the card has anything in. */
  readonly parts: readonly PartOutline[]
}

export const cardOutline = (card: unknown): CardOutline => {
  const c = rec(card)
  const lore = list(c["lore"])
  const shelves = { always: 0, auto: 0, manual: 0, conditional: 0 }
  for (const entry of lore) shelves[loreShelf(entry as LoreEntry)]++
  const part = (name: PartOutline["part"], items: readonly unknown[]): PartOutline => ({
    part: name,
    count: items.length,
    chars: name === "views" ? 0 : sum(items.map(charsOf)),
  })
  const entriesOf = (name: EntryPart) => part(name, list(dig(card, ENTRIES[name])))
  // a state that is one value, a list or a map is one field
  const fields = c["state"] ? Math.max(1, Object.keys(rec(dig(card, ["state", "schema", "properties"]))).length) : 0
  return {
    greetings: list(c["greetings"]).map(pieceOf),
    lore: shelves,
    parts: [
      entriesOf("fiction"),
      entriesOf("lore"),
      part("passages", list(c["passages"])),
      { part: "state" as const, count: fields, chars: 0 },
      ...entryParts.filter((name) => name !== "fiction" && name !== "lore").map(entriesOf),
    ].filter((p) => p.count > 0),
  }
}
