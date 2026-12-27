// The recent transcript (#350) controls how much recent story text the narrator reads each turn; everything earlier
// stays whole in the story's record. Its size is the player's ceiling in tokens over the visible transcript as it is
// read (projection.ts `TranscriptEntry.tokens`). The window is a pure function of the path and that ceiling
// (projection.ts `resolveDeterministicWindow`): no model, provider, hat or wire moves it, so residency, a note's
// dormancy, a dream's exit, a story's view, a preview and the narrate call all stand on one cut. A ceiling the player
// cleared is none (null), never Infinity, so every window crosses JSON as itself (the Schemas below are what the HTTP,
// SSE and CLI exits read). Browser-safe: the client reads this module.
import { Schema } from "effect"
import { NodeId } from "./ids.ts"
import { revisionHash } from "./storage.ts"

const Bound = Schema.Int.check(Schema.isGreaterThan(0))
const Tokens = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The player's say over the recent transcript: a ceiling in tokens, or null for none (they cleared it). The install
 *  keeps one; none kept, the app's default stands (`APP_DEFAULT_RECENT_TOKENS`). */
export const WindowSetting = Schema.Struct({ ceiling: Schema.NullOr(Bound) })
export type WindowSetting = typeof WindowSetting.Type

/** The least the transcript grows between two moves of the cut, in tokens: the cut rests on marks this far apart along
 *  the path, whatever the budget, so the turns after a move append under an unchanged prefix. */
export const WINDOW_STRIDE_TOKENS = 8_192
/** The app's ceiling when the install keeps none (the server and the client), chosen for the writing and the player's to
 *  change; the runtime and the SDK default to none. */
export const APP_DEFAULT_RECENT_TOKENS = 64_000

/** A ceiling a window is cut to, over entries of any measure: what `resolveDeterministicWindow` reads. */
export interface WindowBudgetPolicy {
  /** The most the entries kept hold, in tokens; null: no bound, the whole epoch is kept. */
  readonly ceiling: number | null
  /** The distance between the cut's resting marks (`WINDOW_STRIDE_TOKENS`). */
  readonly stride: number
}

/** The budget as resolved: what `GET /budget` and `tavern budget` show, and what every window was cut to. */
export const WindowBudget = Schema.Struct({
  /** The player's ceiling on the recent transcript as it is read, in tokens; null: none. */
  ceiling: Schema.NullOr(Bound),
  /** Whose it is: the install's, the default the caller brought, or a free chat's own (chat.ts `window`). */
  from: Schema.Literals(["install", "default", "conversation"]),
  /** The distance between the cut's resting marks. */
  stride: Bound,
})
export type WindowBudget = typeof WindowBudget.Type

/** A ceiling as a count of tokens: a number of at least one a count holds (to 2^53), floored; else null, none. */
const declared = (n: number | null | undefined) =>
  typeof n === "number" && n >= 1 && n <= Number.MAX_SAFE_INTEGER ? Math.floor(n) : null

/** The budget from the player's setting. The install's setting stands over `defaultCeiling`, which the app brings
 *  (`APP_DEFAULT_RECENT_TOKENS`) and the runtime leaves at none. */
export const windowBudget = (
  setting: { readonly install?: WindowSetting | undefined; readonly defaultCeiling?: number | null } = {},
): WindowBudget =>
  setting.install
    ? { ceiling: declared(setting.install.ceiling), from: "install", stride: WINDOW_STRIDE_TOKENS }
    : { ceiling: declared(setting.defaultCeiling), from: "default", stride: WINDOW_STRIDE_TOKENS }

/** The revision a write of the install's budget names, read off the budget it was decided on. */
export const budgetRevision = (b: WindowBudget): string =>
  revisionHash(b.from === "install" ? { ceiling: b.ceiling } : {})

/** A caller's budget outside a tavern (the SDK's local story, the lookup capability): its own ceiling on the recent
 *  transcript in tokens (absent or null: none). No default of the app's: absent altogether, the whole epoch is kept. */
export const WindowRequest = Schema.Struct({ ceiling: Schema.optionalKey(Schema.NullOr(Bound)) })
export type WindowRequest = typeof WindowRequest.Type
/** A caller's budget: its ceiling as the install's would stand. */
export const requestedBudget = (r: WindowRequest | undefined): WindowBudget =>
  windowBudget(r && { install: { ceiling: r.ceiling ?? null } })

/** A window as cut on a path (derived.ts `window`): the budget, and where the cut fell. What a story's view, a preview
 *  and a narrate call carry. */
export const WindowView = Schema.Struct({
  budget: WindowBudget,
  cut: Schema.Struct({
    /** The transcript kept, as it is read: what the ceiling counts. */
    tokens: Tokens,
    /** How many of the epoch's nodes fall before the cut, never sent; they stay in the log, the search index and the
     *  notes. */
    outside: Tokens,
    /** The last of them; none when nothing is cut. */
    cutAfter: Schema.optionalKey(NodeId),
  }),
})
export type WindowView = typeof WindowView.Type
