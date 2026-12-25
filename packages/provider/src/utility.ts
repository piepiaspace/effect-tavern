// Low-overhead, single-shot utility text calls (chat titles, provider connection probes).
import { text, type CallOptions, type Effort, type Message, type Model } from "./call.ts"

/** Lowest safe reasoning effort for a short utility call: disables thinking on native Anthropic and Gemini endpoints
 *  (Gemini 3 snaps to `"low"` without thoughts in `call.ts`); on OpenAI-compatible endpoints, steps an explicit effort
 *  down to `"low"` and otherwise omits the field so relays that reject `reasoning_effort` do not fail with 400. */
export const minEffort = (m: Pick<Model, "format" | "effort">): Effort | undefined => {
  if (m.format === "anthropic" || m.format === "gemini") return "off"
  if (m.effort && m.effort !== "off") return "low"
  return undefined
}

/** A single-shot, low-overhead text call for utility tasks: no SDK retries, no cache writes (`oneshot`), and the
 *  lowest safe reasoning effort for the model's wire format (`minEffort`). */
export const utilityText = (
  m: Model,
  messages: readonly Message[],
  o: Omit<CallOptions, "effort" | "maxRetries" | "deliver" | "toolChoice" | "deliverTool"> = {},
) => {
  const effort = minEffort(m)
  return text(m, messages, {
    ...o,
    maxRetries: 0,
    ...(effort && { effort }),
  })
}
