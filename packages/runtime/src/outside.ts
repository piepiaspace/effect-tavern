// What the tavern shares with a running client about callers from outside it (#352, M4): an agent connected over MCP
// (server mcp/), and the writes it makes. Three things cross: what the player has focused
// (the client publishes it, the host holds it, an outside agent reads it as the `tavern://ui/active` resource; a write
// never takes it for its target), what a write changed (the client reads those assets again, so it never needs a
// reload), and a question for the player when an outside call's scope says ask and the agent cannot ask its own user.
// The scope an outside agent holds is the library's one setting (`OutsideSettings`), read at every call.
// Browser-safe: the client reads this module.
import { Schema } from "effect"
import { ScopePreset } from "./catalog/authorize.ts"
import { Risk } from "./catalog/authorize.ts"
import { TargetKind } from "./catalog/receipt.ts"
import { CardId, StoryId } from "./ids.ts"

/** What the player has in front of them, as the client last said: the page (the client's own name for it), and the
 *  card and story it is about, when it is about one. Nothing more: what is on the page is read by its own ids. */
export const UiFocus = Schema.Struct({
  chat: Schema.optionalKey(StoryId),
  page: Schema.String,
  card: Schema.optionalKey(CardId),
  story: Schema.optionalKey(StoryId),
})
export type UiFocus = typeof UiFocus.Type

/** The focus as the host holds it: when it was said, and whether any client is there to say it (none: no focus). */
export const HeldFocus = Schema.Struct({
  focus: Schema.NullOr(UiFocus),
  at: Schema.NullOr(Schema.Int),
})
export type HeldFocus = typeof HeldFocus.Type

/** One thing a write changed, by the receipt's own words for its target (catalog/receipt.ts): a client reads that
 *  asset (or its list) again. */
export const LibraryChange = Schema.Struct({ kind: TargetKind, id: Schema.String })
export type LibraryChange = typeof LibraryChange.Type

/** A question for the player about an outside call: the operation, what the scope asks about, the input as the agent
 *  sent it, and who sent it as it names itself (unverified: for the player's eyes only). */
export const OutsideAsk = Schema.Struct({
  id: Schema.String,
  op: Schema.String,
  title: Schema.String,
  because: Risk,
  input: Schema.Json,
  client: Schema.optionalKey(Schema.String),
})
export type OutsideAsk = typeof OutsideAsk.Type

export const LibraryChanged = Schema.Struct({ kind: Schema.Literal("changed"), changes: Schema.Array(LibraryChange) })
export type LibraryChanged = typeof LibraryChanged.Type

/** A frame of the client's live stream (`GET /live`): what changed, a question asked, a question no longer open
 *  (answered here or elsewhere, or its caller gone). */
export const LiveFrame = Schema.Union([
  LibraryChanged,
  Schema.Struct({ kind: Schema.Literal("ask"), ask: OutsideAsk }),
  Schema.Struct({ kind: Schema.Literal("settled"), id: Schema.String }),
])
export type LiveFrame = typeof LiveFrame.Type

/** The player's answer to an `OutsideAsk` (`POST /live/answers`). */
export const OutsideAnswer = Schema.Struct({ id: Schema.String, approved: Schema.Boolean })
export type OutsideAnswer = typeof OutsideAnswer.Type

/** What an outside agent may do, one setting for the library (`GET`/`PUT /outside`): the scope every MCP call is
 *  judged under, read at the call, so one lowered binds a connected agent's next call. */
export const OutsideSettings = Schema.Struct({ scope: ScopePreset })
export type OutsideSettings = typeof OutsideSettings.Type
/** A library that never set it: read only. */
export const OUTSIDE_DEFAULTS: OutsideSettings = { scope: "readonly" }
