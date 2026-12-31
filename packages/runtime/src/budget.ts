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

/** The least a story's transcript grows between two moves of the cut, in tokens: the cut rests on marks this far apart
 *  along the path, so turns after a move append under an unchanged prefix. Decoupled from free chat's stride. */
export const STORY_WINDOW_STRIDE_TOKENS = 32_768
/** The least a free chat's transcript grows between two moves of the cut, in tokens. */
export const CHAT_WINDOW_STRIDE_TOKENS = 8_192
/** The app's ceiling when the install keeps none (the server and the client), chosen for the writing and the player's to
 *  change; the runtime and the SDK default to none. */
export const APP_DEFAULT_RECENT_TOKENS = 128_000

/** Fixed token reserve for retired-window summaries: Story `<chronicle>` and Chat `<observations>`.
 *  The verbatim transcript cut never subtracts the current turn's rendered summary size, preventing cut oscillation
 *  ("longer summary -> cuts more verbatim -> longer summary"). */
export const CHRONICLE_BUDGET_TOKENS = 8_192
export const OBSERVATION_BUDGET_TOKENS = 4_096

/** Effective stride for a given ceiling: never exceeds half the ceiling, so resting marks stay inside
 *  `resolveDeterministicWindow`'s half-window guard instead of degenerating to per-turn exact cuts on small ceilings. */
export const effectiveWindowStride = (ceiling: number | null, stride: number): number => {
  const base = Math.max(1, Math.floor(stride))
  if (ceiling === null || !Number.isFinite(ceiling)) return base
  return Math.max(1, Math.min(base, Math.floor(Math.max(0, ceiling) / 2)))
}

/** Available input token budget for a single model call when the model declares its context window, leaving room for
 *  `maxOutputTokens` when declared. Returns `undefined` when `contextWindow` is unknown. */
export const availableInputTokens = (
  model: { readonly contextWindow?: number; readonly maxOutputTokens?: number } | undefined,
): number | undefined => {
  if (model?.contextWindow === undefined || !Number.isFinite(model.contextWindow) || model.contextWindow < 1)
    return undefined
  const total = Math.floor(model.contextWindow)
  const output =
    model.maxOutputTokens !== undefined && Number.isFinite(model.maxOutputTokens) && model.maxOutputTokens > 0
      ? Math.floor(model.maxOutputTokens)
      : 0
  return Math.max(1, total - output)
}

/** Respect a model's declared context window when tighter than a loop's default per-step input cap. */
export const boundStepInput = <B extends { readonly maxStepInputTokens?: number }>(
  budget: B,
  model: { readonly contextWindow?: number; readonly maxOutputTokens?: number } | undefined,
): B => {
  const available = availableInputTokens(model)
  if (available === undefined || budget.maxStepInputTokens === undefined || available >= budget.maxStepInputTokens)
    return budget
  return { ...budget, maxStepInputTokens: available }
}

/** A ceiling a window is cut to, over entries of any measure: what `resolveDeterministicWindow` reads. */
export interface WindowBudgetPolicy {
  /** The most the entries kept hold, in tokens; null: no bound, the whole epoch is kept. */
  readonly ceiling: number | null
  /** The distance between the cut's resting marks (`STORY_WINDOW_STRIDE_TOKENS` / `CHAT_WINDOW_STRIDE_TOKENS`). */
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
): WindowBudget => {
  const from = setting.install ? "install" : "default"
  const ceiling = declared(setting.install ? setting.install.ceiling : setting.defaultCeiling)
  return { ceiling, from, stride: effectiveWindowStride(ceiling, STORY_WINDOW_STRIDE_TOKENS) }
}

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
