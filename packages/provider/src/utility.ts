// Low-overhead, single-shot utility text calls (chat titles, provider connection probes).
import { text, type CallOptions, type Message, type Model } from "./call.ts"
import { minEffort } from "./effort.ts"
export { minEffort } from "./effort.ts"

/** A single-shot, low-overhead text call for utility tasks: no SDK retries, no cache writes (`oneshot`), and the
 *  lowest safe reasoning effort by default. */
export const utilityText = (
  m: Model,
  messages: readonly Message[],
  o: Omit<CallOptions, "maxRetries" | "deliver" | "toolChoice" | "deliverTool"> = {},
) => {
  const effort = o.effort ?? minEffort(m)
  return text(m, messages, {
    ...o,
    maxRetries: 0,
    ...(effort && { effort }),
  })
}
