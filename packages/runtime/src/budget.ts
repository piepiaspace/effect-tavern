// The recent transcript's budget (#350): what a narrate request is held to, two bounds that answer different questions
// and never stand in for each other. The player's: how much of the story's recent history the narrator reads word for
// word, counted as it is read (the visible transcript, projection.ts `TranscriptEntry.tokens`), a pure function of the
// path and the ceiling (projection.ts `resolveDeterministicWindow`). The model's: whether the request can be sent at
// all, the whole of it as assembled (every part, the history as it goes on the wire) with the output cap its call
// states, within the context the narrate model declares. The cut lands at the later of the two, and one request
// preparation reads both (capabilities/narrate-request.ts). A bound is known or it is not: a model that declares no
// context is held to none, a ceiling the player cleared is none (null); nothing here makes a number up, and none is
// ever Infinity, so every reading crosses JSON as itself (the Schemas below are what the HTTP, SSE and CLI exits
// read). Neither bound is stored on the path: raising one brings back what fits at once. The prefix cache is the
// provider's (provider cache.ts): it never moves the cut. Browser-safe: the client reads this module.
import { outputCap } from "@effect-tavern/provider/src/output.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { Schema } from "effect"
import { InputComposition } from "./composition.ts"
import type { Hat } from "./fragment.ts"
import { NodeId } from "./ids.ts"

const Bound = Schema.Int.check(Schema.isGreaterThan(0))
const Tokens = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The player's say over the recent transcript: a ceiling in tokens, or null for none (they cleared it). The install
 *  keeps one; none kept, the app's default stands (`APP_DEFAULT_RECENT_TOKENS`). */
export const WindowSetting = Schema.Struct({ ceiling: Schema.NullOr(Bound) })
export type WindowSetting = typeof WindowSetting.Type

/** The least the transcript grows between two moves of the cut, in tokens: the cut rests on marks this far apart along
 *  the path, whatever the budget, so the turns after a move append under an unchanged prefix. */
export const WINDOW_STRIDE_TOKENS = 8_192
/** The app's ceiling when the install keeps none (the server and the client); the runtime and the SDK default to none. */
export const APP_DEFAULT_RECENT_TOKENS = 64_000

/** A ceiling a window is cut to, over entries of any measure: what `resolveDeterministicWindow` reads. */
export interface WindowBudgetPolicy {
  /** The most the entries kept hold, in tokens; null: no bound, the whole epoch is kept. */
  readonly ceiling: number | null
  /** The distance between the cut's resting marks (`WINDOW_STRIDE_TOKENS`). */
  readonly stride: number
}

/** The two bounds, each as known: what `GET /budget` and `tavern budget` show, and what every reading was cut to. */
export const WindowBudget = Schema.Struct({
  /** The player's ceiling on the recent transcript as it is read, in tokens; null: none. */
  player: Schema.NullOr(Bound),
  /** Whose it is: the install's, or the default the caller brought. */
  from: Schema.Literals(["install", "default"]),
  /** The narrate model as its entry declares it: the context it holds, and the output cap its call states (provider
   *  output.ts `outputCap`); each null when unstated. The request's whole input and that cap fit the context. */
  model: Schema.Struct({ context: Schema.NullOr(Bound), output: Schema.NullOr(Bound) }),
  /** The distance between the cut's resting marks. */
  stride: Bound,
})
export type WindowBudget = typeof WindowBudget.Type

/** The narrate model's side of a budget, as its entry says it (provider providers.ts `ModelEntry`). */
export interface WindowModel {
  readonly contextTokens?: number | undefined
  readonly maxOutputTokens?: number | undefined
}
/** A bound as a count of tokens: a number of at least one a count holds (to 2^53), floored; else it bounds nothing. */
const declared = (n: number | null | undefined) =>
  typeof n === "number" && n >= 1 && n <= Number.MAX_SAFE_INTEGER ? Math.floor(n) : null

/** The budget from the narrate model's entry and the player's setting. The install's setting stands over
 *  `defaultCeiling`, which the app brings (`APP_DEFAULT_RECENT_TOKENS`) and the runtime leaves at none. */
export const windowBudget = (
  model: WindowModel = {},
  setting: { readonly install?: WindowSetting | undefined; readonly defaultCeiling?: number | null } = {},
): WindowBudget => {
  const [player, from] = setting.install
    ? [declared(setting.install.ceiling), "install" as const]
    : [declared(setting.defaultCeiling), "default" as const]
  return {
    player,
    from,
    model: { context: declared(model.contextTokens), output: outputCap(model) },
    stride: WINDOW_STRIDE_TOKENS,
  }
}

/** Where a story's window comes from, read on every request (library.ts on the server, the SDK's local story): the
 *  budget, and the narrate request as its model would carry it, unbound: the hat it wears, whose texts ride every
 *  request, and its wire say, whose `reasoningBack` decides what the history costs as it goes out. A request reads it
 *  before any model is bound (a story's view, the lookup's cut); the narrate call itself reads its bound model's. */
export interface WindowSource {
  readonly budget: WindowBudget
  readonly hat?: Hat | undefined
  readonly wire?:
    | {
        readonly format?: Format | undefined
        readonly prefill?: boolean | undefined
        readonly reasoningBack?: boolean | undefined
      }
    | undefined
}

/** A caller's budget outside a tavern (the SDK's local story, the lookup capability): its own ceiling on the recent
 *  transcript in tokens (absent or null: none) and what the narrate model declares (absent: unknown, nothing to bound
 *  by). No default of the app's: absent altogether, the whole epoch is kept. */
export const WindowRequest = Schema.Struct({
  ceiling: Schema.optionalKey(Schema.NullOr(Bound)),
  model: Schema.optionalKey(
    Schema.Struct({ contextTokens: Schema.optionalKey(Bound), maxOutputTokens: Schema.optionalKey(Bound) }),
  ),
})
export type WindowRequest = typeof WindowRequest.Type
/** A caller's window source: its ceiling as the install's would stand, no hat, the wire its model's own. */
export const requestedSource = (r: WindowRequest | undefined): WindowSource => ({
  budget: windowBudget(r?.model, r && { install: { ceiling: r.ceiling ?? null } }),
})

/** A window as one request preparation read it (capabilities/narrate-request.ts): the budget, the cut on the path,
 *  and whether the request as assembled fits the model. Over a request whose turn is not yet known (`baseline`: the
 *  standing request at a path, before its lookup, what decides which notes and residents still hold; a story's view
 *  and `tavern story window`), or over one assembled for its turn (`request`: a preview, a narrate call as sent),
 *  which carries the baseline's materials and more, so with no action of its own it only ever cuts more. */
export const WindowView = Schema.Struct({
  budget: WindowBudget,
  cut: Schema.Struct({
    /** The transcript kept, as it is read: what the player's ceiling counts. */
    tokens: Tokens,
    /** How many of the epoch's nodes fall before the cut; they stay in the log, the search index and the notes. */
    outside: Tokens,
    /** The last of them; none when nothing is cut. */
    cutAfter: Schema.optionalKey(NodeId),
    /** The bound that placed the cut: the player's, the model's (it cut past the player's), or none. */
    binds: Schema.Literals(["player", "model", "none"]),
  }),
  fit: Schema.Struct({
    /** What the model's context still holds past the input and the output cap; null when no context is declared. */
    room: Schema.NullOr(Tokens),
    /** How far the input and the output cap pass the context, with no history left to cut; 0 when they fit (or no
     *  context is declared). Sent all the same: an estimate is no tokenizer, and the upstream is the one to say. */
    over: Tokens,
  }),
  reading: Schema.Literals(["baseline", "request"]),
})
export type WindowView = typeof WindowView.Type

/** One request's reading: its window and its input by part, estimated (composition.ts). What a preview shows and a
 *  narrate call carries, landed, failed, refused or cut before it was sent alike. */
export const RequestReading = Schema.Struct({ window: WindowView, input: InputComposition })
export type RequestReading = typeof RequestReading.Type
