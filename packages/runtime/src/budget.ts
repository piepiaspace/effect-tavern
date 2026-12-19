// The recent transcript's budget (#350). The window the narrator reads (projection.ts `resolveDeterministicWindow`)
// keeps the story's recent history word for word, bounded by the lesser of two things: the player's own ceiling on
// that history in tokens, and what the narrate model can still hold of it once its reply's room and everything else the
// request carries (the standing context, the hat, the turn's own material) are counted. Each is known or it is not:
// a model that does not declare its context has no room to speak of (null), and a ceiling the player cleared is none
// (null); with neither, the window keeps everything. Nothing here makes a number up. Neither bound is stored on the
// path, so raising either brings back the history that fits at once. Every bound is `number | null`, never Infinity,
// so it crosses JSON as itself. The prefix cache is the provider's (provider cache.ts): it never moves the cut.
// Browser-safe: the client reads this module.
import { Schema } from "effect"
import type { NodeId } from "./ids.ts"

/** The player's say over the recent transcript: a ceiling in tokens, or null for none (they cleared it). The install
 *  keeps one; none kept, the app's default stands (`APP_DEFAULT_RECENT_TOKENS`). */
export const WindowSetting = Schema.Struct({ ceiling: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))) })
export type WindowSetting = typeof WindowSetting.Type

/** The least the transcript grows between two moves of the cut, in tokens: the cut rests on marks this far apart along
 *  the path, whatever the budget, so the turns after a move append under an unchanged prefix. */
export const WINDOW_STRIDE_TOKENS = 8_192
/** The app's ceiling when the install keeps none (the server and the client); the runtime and the SDK default to none. */
export const APP_DEFAULT_RECENT_TOKENS = 64_000

/** The budget a window is cut to: what `resolveDeterministicWindow` reads. */
export interface WindowBudgetPolicy {
  /** The most the recent transcript holds, in tokens; null: no bound, the whole epoch is kept. */
  readonly ceiling: number | null
  /** The distance between the cut's resting marks (`WINDOW_STRIDE_TOKENS`). */
  readonly stride: number
}
/** A budget as resolved, with where each bound comes from: what the inspector, the settings and `tavern budget` show. */
export interface WindowBudget extends WindowBudgetPolicy {
  /** The narrate model's declared context; null when its entry declares none. */
  readonly modelContext: number | null
  /** The room its reply keeps (its declared output; 0 when it declares none). */
  readonly reservedOut: number
  /** What the request carries beside the history, as counted for this budget (window-cost.ts, composition.ts). */
  readonly nonHistory: number
  /** What the model holds of the history: its context less the reply's room and `nonHistory`; null when unknown. */
  readonly modelRoom: number | null
  /** The player's ceiling in force; null when there is none. */
  readonly player: number | null
  /** Whose the player's ceiling is: the install's, or the default the caller brought. */
  readonly from: "install" | "default"
  /** The bound that holds: the lesser of the two (the player's when they meet), or none at all. */
  readonly binds: "player" | "model" | "none"
}
/** The narrate model's side of a budget, as its entry says it (provider providers.ts `Model`). */
export interface WindowModel {
  readonly contextTokens?: number | undefined
  readonly maxOutputTokens?: number | undefined
}
const declared = (n: number | undefined) => (n !== undefined && Number.isFinite(n) && n > 0 ? Math.floor(n) : null)

/** The budget from the narrate model, the player's setting and what the request carries beside the history
 *  (`nonHistory`: 0 where no story is named, a story's standing cost for its next turn, the request's own cost once it
 *  is assembled). The install's setting stands over `defaultCeiling`, which the app brings
 *  (`APP_DEFAULT_RECENT_TOKENS`) and the runtime leaves at none. */
export const windowBudget = (
  model: WindowModel = {},
  setting: { readonly install?: WindowSetting | undefined; readonly defaultCeiling?: number | null } = {},
  nonHistory = 0,
): WindowBudget => {
  const modelContext = declared(model.contextTokens)
  const reservedOut = declared(model.maxOutputTokens) ?? 0
  const carried = Math.max(0, Math.round(nonHistory))
  const modelRoom = modelContext === null ? null : Math.max(0, modelContext - reservedOut - carried)
  const [player, from] = setting.install
    ? [setting.install.ceiling, "install" as const]
    : [setting.defaultCeiling ?? null, "default" as const]
  const binds =
    player !== null && (modelRoom === null || player <= modelRoom) ? "player" : modelRoom !== null ? "model" : "none"
  return {
    ceiling: binds === "player" ? player : binds === "model" ? modelRoom : null,
    stride: WINDOW_STRIDE_TOKENS,
    modelContext,
    reservedOut,
    nonHistory: carried,
    modelRoom,
    player,
    from,
    binds,
  }
}

/** A window as it is read: its budget, and with a story named, the cut on the path (projection.ts
 *  `resolveDeterministicWindow`): what the kept transcript costs, how many of the epoch's nodes fall before it (they
 *  stay in the log, the search index and the notes), and the last of them. A story's view reads it for its next turn
 *  (`CardView.window`), a preview and a narrate call for their request. */
export interface WindowView {
  readonly budget: WindowBudget
  readonly cut?: { readonly tokens: number; readonly outside: number; readonly cutAfter?: NodeId }
}
