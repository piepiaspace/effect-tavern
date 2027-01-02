import { patternProblem, type Entry, type PolishConfig, type PolishJudge } from "@effect-tavern/runtime/src/polish.ts"
import { t, type Words, words } from "./i18n.ts"

/** Validate a lexicon pattern and return a reactive localized error, or `undefined` when valid and safe. */
export const patternError = (pattern: string): Words | undefined => {
  const problem = patternProblem(pattern)
  if (!problem) return undefined
  return problem.kind === "unsafe" || problem.kind === "too-long"
    ? words(() => t("polish.unsafePattern"))
    : words(() => t("polish.invalidPattern"))
}

/** Parse a per-1k-chars frequency cap input: blank or <= 0 means zero-tolerance (omitted). */
export const parseMax = (raw: string): number | undefined => {
  const s = raw.trim()
  if (!s) return undefined
  const n = Number(s)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return n
}

/** Display string for a lexicon entry's `max` cap: blank when zero-tolerance. */
export const formatMax = (max: number | undefined): string => (max !== undefined && max > 0 ? String(max) : "")

/** Normalize a lexicon entry from the editor: trim label & pattern, preserve `tag`, keep `max` only for `density`, and `enabled`. */
export const cleanLex = (e: Entry): Entry => ({
  id: e.id,
  ...(e.label?.trim() ? { label: e.label.trim() } : {}),
  pattern: e.pattern.trim(),
  ...(e.tag ? { tag: e.tag } : {}),
  ...(e.max !== undefined && (e.tag === undefined || e.tag === "density") ? { max: e.max } : {}),
  ...(e.enabled !== undefined ? { enabled: e.enabled } : {}),
})

/** Normalize a semantic polish judge entry: trim label and criteria, preserve explicit scope and disabled state. */
export const cleanJudge = (j: PolishJudge): PolishJudge => ({
  id: j.id,
  label: j.label.trim(),
  judge: j.judge.trim(),
  ...(j.scope ? { scope: j.scope } : {}),
  ...(j.enabled === false ? { enabled: false } : {}),
})

/** Normalize pack-level polish config: preserve explicit boolean `echo` (including `false`), omit empty judges. */
export const cleanPolish = (cfg: PolishConfig | undefined): PolishConfig | undefined => {
  if (!cfg) return undefined
  const echo = typeof cfg.echo === "boolean" ? cfg.echo : undefined
  const judges = cfg.judges?.map(cleanJudge).filter((j) => j.label || j.judge)
  if (echo === undefined && (!judges || judges.length === 0)) return undefined
  return {
    ...(echo !== undefined ? { echo } : {}),
    ...(judges && judges.length > 0 ? { judges } : {}),
  }
}
