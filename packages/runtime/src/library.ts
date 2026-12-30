import type { CardId, DepotId, NodeId, PackId, PersonaId, StoryId } from "./ids.ts"
import type { Revision } from "./revision.ts"
// Shared library records and read contracts, independent of persistence and transport.
import type { Card, ShownGreeting as Greeting } from "./card.ts"
import type { StateSpec } from "./state.ts"
import type { ViewSpec } from "./frontend/schema.ts"
import type { Cond } from "./cond.ts"
import type { Input } from "./journal.ts"
import type { Local, shown } from "./layer.ts"
import type { Facets } from "./assembly.ts"
import type { Failure } from "./projection.ts"
import type { Phase } from "./session.ts"
import type { PipelinePolicy, StandingPlan } from "./plan.ts"
import type { WindowView } from "./budget.ts"
import type { ChatInput, ChatSettings } from "./chat.ts"

/** Number a colliding name within an asset collection, skipping the asset being renamed and both
 *  spellings of an existing numbered name (e.g. "模板 2" and "模板2"). */
export const uniqueAssetName = (
  existing: readonly { id: string; name: string }[],
  desired: string,
  selfId?: string,
): string => {
  const base = desired.trim()
  if (!base) return desired
  const taken = new Set(existing.filter((x) => x.id !== selfId).map((x) => x.name.trim()))
  if (!taken.has(base)) return base
  const root = base.replace(/\s+\d+$/, "") || base
  for (let n = 2; ; n++) if (!taken.has(`${root} ${n}`) && !taken.has(`${root}${n}`)) return `${root} ${n}`
}

/** The most a card file may weigh, in bytes, wherever one travels: an upload, a link, a card library's file. A
 *  ceiling so that no request can ask the host to hold an unbounded body, read whole and judged by the gate up to the
 *  last byte (server test/serve.test.ts). Cards in the wild run to several MB, a dozen with what some authors inline; this
 *  is well clear of them. What the gate is held to is 4,000,000 characters of prose within 512 MB of memory,
 *  narration or speech (test/gate-budget.test.ts, about 12 MB of Chinese text); a card of 32 MB of prose is let in by the ceiling but is not
 *  what that budget covers. */
export const CARD_BYTES = 32 * 1024 * 1024
/** The most a card bundle (a .zip, or a card and its files fetched one by one) may weigh where it crosses a network:
 *  an upload, a link, a card library. A ceiling against a body that would fill memory, not a size a card should be;
 *  a folder or .zip read from the player's own disk has none. */
export const BUNDLE_UPLOAD_BYTES = 512 * 1024 * 1024
/** How a card reached this install, the install's own fact beside the author's `creator` / `version` / `source` in the
 *  card: a file the player gave, a single card's link (`url`), the workshop, or a card library (`depot`, its location;
 *  `version` the entry's when it was taken). `edited`: the player has since installed their own changes over what
 *  arrived. */
export interface Origin {
  via: "file" | "link" | "workshop" | "depot"
  url?: string
  depot?: string
  version?: string
  edited?: boolean
}
export interface CardView {
  id: CardId
  title: string
  summary?: string // one line on what this card is
  creator?: string
  version?: string
  source?: string
  origin: Origin
  facets: Facets // what the card is, off its structure (session.ts `facets`): the keys a client draws in its own words
  heading?: string // what titles a turn (Card.heading); absent, turns have no titles
  pipeline?: PipelinePolicy // card + active knots before a story override, for the story policy controls
  /** A story's view: the plan a player's line at its head would run now, resolved once on the server (session.ts
   *  `plan`) over the knots active there, the card, the default and the story's policy; a client shows it and derives
   *  nothing. Absent on a card's view with no story. */
  plan?: StandingPlan
  /** A story's view: the recent transcript's window at its head (budget.ts `WindowView`), its budget and its cut, the
   *  one a line there is narrated over. Read again with the plan; absent on a card's view with no story. */
  window?: WindowView
  /** A story's view: the revision the story stands at (revision.ts), the one a write decided on this view names.
   *  Absent on a card's view with no story. */
  revision?: Revision
  greetings: readonly Greeting[] // the openings: a story starts with one (greet, by index) or, with none, with the player's line
  guard: number // must-nots check enforces: a count, never the words
  lore: { entries: number; layers: number } // the card's size; what is readable now is on the node
  tokens: { head: number } // what the card's own text costs each turn, estimated
  fiction: readonly { id: string; label?: string; when?: Cond }[] // the fiction's modules without their text
  catalogs?: Card["catalogs"]
  /** The card's bundle files: normalized bundle path to the host path that serves its bytes (`/__media/<sha256>.<ext>`).
   *  Absent on a card without any (media.ts `resolveCatalogUrl`). */
  assets?: Readonly<Record<string, string>>
  media?: Card["media"]
  views?: readonly ViewSpec[]
  /** Server-compiled JS for each view's TypeScript `script`, keyed by `view.id` (cached per prepared card). */
  compiledViewScripts?: Readonly<Record<string, string>>
  state?: StateSpec
  local: Local
  mediaAgents: readonly string[] // the roles that make media by themselves here: the story's own, else the card's
  pack: PackId | null
  persona: PersonaId | null // the persona this view wears: its story's, with no story the card's (server library.ts `personaFor`)
  cardPersonaLabel?: string // the card default’s name or opening sentence, including when another persona is picked
  personaChoice: "follow" | "none" | "picked"
  follows: string | null // what following the install's default gives on this card: that persona, or none where the card does not inherit
  layer: ReturnType<typeof shown>
  timelineKey: string // opaque (session.ts `timelineKey`): equal keys, equal `timeline()`; a client compares it with === and nothing else
}
/** Decode a persisted story pick. Only an explicit null silences the card persona. */
export const storyPersona = (
  id: string | null | undefined,
  yields: boolean,
  find: (id: string) => Persona | undefined,
) => {
  if (id == null) return id === null && !yields ? null : undefined
  const persona = find(id)
  return persona && { ...persona, yields }
}
/** A conversation as the library keeps it (server sqlite-stories.ts, sqlite-chats.ts): a story of a card, or a free
 *  chat (chat.ts) with no card under it. One table and one log tree for both, told apart by `kind`, never by a card
 *  that may be missing. */
export type StoredConversation = StoredStory | StoredChat
export interface StoredStory {
  kind: "story"
  id: StoryId
  card: CardId
  title: string | null
  starred: boolean
  pack: PackId | null
  persona: PersonaId | null
  policy: PipelinePolicy | null // the player's stage policy for the story, the outer clamp (plan.ts); null: none
  // the roles that make media by themselves after its turns; empty, none of them; null, the card's (`Local.mediaAgents`)
  mediaAgents: readonly string[] | null
  updated: number
  turns: number
  last: Input | null
}
/** A free chat's row: its run settings as the panel edits them now (chat.ts `ChatSettings`), never a card, a pack, a
 *  persona or a stage policy. `turns` and `last` are its head line's, as a story's; `first` is the earliest line it
 *  still holds, on whatever branch: what it is called until the player names it, so the name holds as it grows. */
export interface StoredChat {
  kind: "chat"
  id: StoryId
  card: null
  title: string | null
  starred: boolean
  settings: ChatSettings
  updated: number
  turns: number
  last: ChatInput | null
  first: ChatInput | null
  /** The failed story call it was opened on (chat.ts `ChatIncidentGrant`), by the conversation and the node; null when
   *  it was opened by a line. What the grant froze is the timeline's, never the list's. */
  incident: { conversation: StoryId; node: NodeId } | null
}
/** A free chat as a list draws it: whether a run is in flight on it now. */
export interface ChatRow extends StoredChat {
  busy: boolean
}
/** What a story is doing now: the running turn's phase, and the background work under it, by the node it stands on. */
export interface Activity {
  busy: Phase | null
  preparing?: NodeId // the next turn's notes, given up when the player goes on
  keeping?: NodeId // the branch's notes, kept under later turns
  making?: readonly Making[] // what the media companions are making, beside any turn
  mediaFailures?: readonly MediaFailure[] // the runs of theirs that failed, each until another is begun in its place
  contentRevision: number // moves with every node the background writes (revision.ts `content`), for `GET /nodes?since=`
}
/** One companion at work on one turn (story-turn.ts). */
export interface Making {
  readonly node: NodeId
  readonly agent: string
  /** The one item it makes again, by its `itemId`. */
  readonly item?: string
  /** The outside tool it is waiting on. */
  readonly label?: string
}
/** A companion's run that made nothing, and why: the player hears of one nobody was listening to here alone. */
export interface MediaFailure extends Omit<Making, "label"> {
  readonly at: number
  readonly failure: Failure
  /** The failed call among the node's (the Inspector's, an incident chat's); absent when it failed before any was made. */
  readonly callSeq?: number
}
export interface StoryRow extends StoredStory, Activity {}
export interface Listing {
  current: StoryId | null
  stories: readonly StoryRow[]
}
export type CardRow = { id: CardId; title: string; summary?: string; facets?: Facets; origin: Origin }
/** One card of a card library's index (server depot.ts): what the library says of it, and where its file is. */
export interface DepotEntry {
  id: CardId
  title: string
  summary?: string
  creator?: string
  version?: string
  file: string
}
/** A card library the install knows: a name and where it is (a directory, or the https URL of its index). */
export interface DepotRow {
  id: DepotId
  name: string
  location: string
}
/** A library's cards against the shelf: `absent`, `installed` from this library at this version, `update` (from this
 *  library, another version), or `taken` (the id is a card that came from somewhere else). */
export interface DepotView extends DepotRow {
  entries: readonly (DepotEntry & { state: "absent" | "installed" | "update" | "taken"; edited?: boolean })[]
}
export interface Hit {
  id: StoryId
  turn: number
  kind: "input" | "note" | "reply" | "told" // the field the snippet is from (evidence.ts `HistorySearchHit`)
  text: string
  count: number
}
export interface Persona {
  id: PersonaId
  name: string
  text: string
  default?: boolean // on the wire: the listing's mark (one persona or none), a write's mark or unmark
}
