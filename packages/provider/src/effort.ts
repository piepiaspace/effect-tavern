import type { Format } from "./url.ts"

export type Effort = "off" | "low" | "medium" | "high" | "max"

/** Lowest safe reasoning effort for a short utility call: disables thinking on native Anthropic and Gemini endpoints
 *  (Gemini 3 snaps to `"low"` without thoughts in `call.ts`); on OpenAI-compatible endpoints, steps an explicit effort
 *  down to `"low"` and otherwise omits the field so relays that reject `reasoning_effort` do not fail with 400. */
export const minEffort = (m: { format: Format; effort?: Effort }): Effort | undefined => {
  if (m.format === "anthropic" || m.format === "gemini") return "off"
  if (m.effort && m.effort !== "off") return "low"
  return undefined
}

const GEMINI_BUDGET: Record<Effort, number> = { off: 0, low: 2048, medium: 8192, high: 24576, max: 32768 }
const GEMINI_1_RE = /(^|[/.])gemini-1(?:[.-]|$)/i
const GEMINI_2_RE = /(^|[/.])gemini-2(?:[.-]|$)/i
const GEMINI_PRE2_RE = /(^|[/.])gemini-pro(?:-vision)?$/i
const GEMINI_ROBOTICS_15_RE = /(^|[/.])gemini-robotics-er-1\.5(?:[.-]|$)/i
const GEMINI_ANY_RE = /(^|[/.])gemini-/i

const usesGemini3ThinkingLevel = (modelId: string): boolean =>
  GEMINI_ANY_RE.test(modelId) &&
  !GEMINI_1_RE.test(modelId) &&
  !GEMINI_2_RE.test(modelId) &&
  !GEMINI_PRE2_RE.test(modelId) &&
  !GEMINI_ROBOTICS_15_RE.test(modelId) &&
  !/gemini-3-pro-image/i.test(modelId)

const geminiThinkingConfig = (effort: Effort, modelId?: string): Record<string, unknown> => {
  const includeThoughts = effort !== "off"
  if (modelId !== undefined && usesGemini3ThinkingLevel(modelId)) {
    const thinkingLevel = effort === "off" ? "low" : effort === "max" ? "high" : effort
    return { thinkingLevel, includeThoughts }
  }
  let budget = GEMINI_BUDGET[effort]
  if (modelId !== undefined && GEMINI_2_RE.test(modelId)) {
    const min = /2\.5-pro/i.test(modelId) ? 128 : 0
    const max = /2\.5-pro/i.test(modelId) ? 32768 : 24576
    budget = Math.min(max, Math.max(min, budget))
  }
  return { thinkingBudget: budget, includeThoughts }
}

/** Deckled's reasoning-effort table, cut to three formats. `off` is only sent where the format has an off value. */
export const effortOptions = (
  format: Format,
  effort: Effort,
  modelId?: string,
): Record<string, Record<string, unknown>> => {
  switch (format) {
    case "anthropic":
      return {
        anthropic:
          effort === "off"
            ? { thinking: { type: "disabled" } }
            : { thinking: { type: "adaptive", display: "summarized" }, effort: effort === "max" ? "max" : effort },
      }
    case "gemini":
      return {
        google: { thinkingConfig: geminiThinkingConfig(effort, modelId) },
      }
    case "openai-compatible":
      return effort === "off" ? {} : { compat: { reasoningEffort: effort } }
  }
}

/** The safety threshold a gemini call sends for the four adjustable harm categories. */
export const geminiThreshold = (modelId?: string): "OFF" | "BLOCK_NONE" =>
  modelId !== undefined && (GEMINI_1_RE.test(modelId) || GEMINI_PRE2_RE.test(modelId)) ? "BLOCK_NONE" : "OFF"
