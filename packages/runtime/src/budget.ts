// The window's budget (#348). Two things bound the window the narrator reads (projection.ts
// `resolveDeterministicWindow`), and the lesser holds: what the narrate model can hold (its context less the room the
// reply and the turn's own material need) and the player's own ceiling, the install's with a story's own over it, null
// leaving it to the model. Neither is stored on the path, so raising either brings back the history that fits at once.
// The prefix cache is another thing, the provider's (provider cache.ts): it never moves the cut.
import { Schema } from "effect"
import type { NodeId } from "./ids.ts"

/** The player's say over the window: a ceiling in tokens, or null for whatever the narrate model holds. The install
 *  keeps one (none: `WINDOW_DEFAULTS.ceiling`); a story may keep its own over it. */
export const WindowSetting = Schema.Struct({ ceiling: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))) })
export type WindowSetting = typeof WindowSetting.Type

/** What a budget falls back on, as data: the player's ceiling while neither the install nor the story sets one; the
 *  context of a model that does not say its own; the reply's room when the model does not say its output; the room the
 *  turn's own material takes (its recall, its line, its directions); the stride; the exchanges always kept. */
export const WINDOW_DEFAULTS = {
  ceiling: 48_000,
  context: 128_000,
  reply: 8_000,
  turn: 8_000,
  stride: 8_192,
  keep: 4,
} as const

/** The budget a window is cut to: what `resolveDeterministicWindow` reads. */
export interface WindowBudgetPolicy {
  /** The most the window holds, the standing head included, in tokens. */
  readonly ceiling: number
  /** The window's tail past its last handoff at which the next handoff is prewarmed (dreamer.ts `prepareHandoff`). */
  readonly prewarm: number
  /** The fewest exchanges a cut keeps, whatever it costs; interludes never count. */
  readonly keep: number
  /** The least the path grows between two moves of the cut, in tokens: past its handoffs the cut rests on the path's own
   *  marks this far apart, so the turns after a move append under an unchanged prefix. */
  readonly stride: number
}
/** A budget as resolved, with where it comes from: what the inspector, the settings and `tavern budget` show. */
export interface WindowBudget extends WindowBudgetPolicy {
  /** What the narrate model holds of the window: its context less the reply's and the turn's room. */
  readonly model: number
  /** The player's ceiling in force; null leaves it to the model. */
  readonly player: number | null
  /** Whose the player's ceiling is: the story's own, the install's, or the default. */
  readonly from: "story" | "install" | "default"
  /** The bound that holds, the lesser of the two (the player's when they meet). */
  readonly binds: "model" | "player"
}
/** The narrate model's side of a budget, as its entry says it (provider providers.ts `Model`). */
export interface WindowModel {
  readonly contextTokens?: number | undefined
  readonly maxOutputTokens?: number | undefined
}
/** The budget from the narrate model and the player's settings: a story's own over the install's over the default. */
export const windowBudget = (
  model: WindowModel = {},
  setting: { readonly story?: WindowSetting | null | undefined; readonly install?: WindowSetting | undefined } = {},
): WindowBudget => {
  const context = model.contextTokens ?? WINDOW_DEFAULTS.context
  const room = Math.min(
    (model.maxOutputTokens ?? WINDOW_DEFAULTS.reply) + WINDOW_DEFAULTS.turn,
    Math.floor(context / 2),
  )
  const held = Math.max(0, context - room)
  const [player, from] = setting.story
    ? [setting.story.ceiling, "story" as const]
    : setting.install
      ? [setting.install.ceiling, "install" as const]
      : [WINDOW_DEFAULTS.ceiling, "default" as const]
  const binds = player !== null && player <= held ? "player" : "model"
  const ceiling = player !== null && binds === "player" ? player : held
  return {
    ceiling,
    prewarm: Math.floor((ceiling * 2) / 3),
    keep: WINDOW_DEFAULTS.keep,
    stride: WINDOW_DEFAULTS.stride,
    model: held,
    player,
    from,
    binds,
  }
}

/** The window a story's next turn reads: its budget, and with a story named, the cut on the path to its head (projection.ts
 *  `resolveDeterministicWindow`): what the window costs, the standing head included, and the last node cut away. */
export interface WindowView {
  readonly budget: WindowBudget
  readonly cut?: { readonly tokens: number; readonly cutAfter?: NodeId }
}
