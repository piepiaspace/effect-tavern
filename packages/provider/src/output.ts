// The output cap a call states (#350): one number, what the call sends and what the recent transcript's budget reserves
// for the reply (runtime budget.ts). Pure and import-free beside types, so the prompt compiler and the client carry it
// without the provider schemas.
import type { CallOptions, Model } from "./call.ts"

/** The output cap a call on a model states, the one number the call sends (`effectiveOptions`) and the recent
 *  transcript's budget reserves for the reply (runtime budget.ts `windowBudget`): the entry's `maxOutputTokens`, a
 *  whole count of at least one; null when it declares none, or none a count holds (0, NaN, past 2^53), so the
 *  call states no cap. Nothing is added to it: the adapters send it as it is (@ai-sdk/openai-compatible `max_tokens`,
 *  @ai-sdk/google `maxOutputTokens`, @ai-sdk/anthropic `max_tokens`), and the one addition an adapter makes, Anthropic's
 *  `max_tokens + thinking.budget_tokens`, follows only a `thinking: { type: "enabled" }` the harness never sends (its
 *  effort goes out `adaptive` or `disabled`, call.ts `effortOptions`). Unstated, the openai-compatible and Google
 *  adapters send nothing and the upstream decides; the Anthropic one fills `max_tokens` from a per-model table it does
 *  not export, so no harness number can name it: a budget then reserves nothing, and says so (null). */
export const outputCap = (m: { readonly maxOutputTokens?: number | undefined }): number | null =>
  typeof m.maxOutputTokens === "number" && m.maxOutputTokens >= 1 && m.maxOutputTokens <= Number.MAX_SAFE_INTEGER
    ? Math.floor(m.maxOutputTokens)
    : null
/** A call's options over its model's own: the output cap it states (`outputCap`) and its effort, unless the call names
 *  its own. */
export const effectiveOptions = (m: Model, o: CallOptions): CallOptions => {
  const cap = outputCap(m)
  return { ...(cap !== null && { maxOutputTokens: cap }), ...(m.effort !== undefined && { effort: m.effort }), ...o }
}
