import type { Entry, PolishConfig, PolishJudge } from "@effect-tavern/runtime/src/polish.ts"
import { newId } from "./id.ts"
import { t } from "./i18n.ts"

export const FILE = "lexicon.json"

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

/** Normalize a lexicon entry from the editor: trim pattern and hint, drop blank hint, preserve `max` and `enabled`. */
export const cleanLex = (e: Entry): Entry => ({
  id: e.id,
  pattern: e.pattern.trim(),
  ...(e.hint?.trim() ? { hint: e.hint.trim() } : {}),
  ...(e.max !== undefined ? { max: e.max } : {}),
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

/** The entries in a file's text, or why it is not a lexicon. */
export const parseLexicon = (text: string): { entries: Entry[] } | { error: string } => {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return { error: t("lexicon.notJson") }
  }
  const list = Array.isArray(v)
    ? v
    : v && typeof v === "object" && Array.isArray((v as { lexicon?: unknown }).lexicon)
      ? (v as { lexicon: unknown[] }).lexicon
      : undefined
  if (!list) return { error: t("lexicon.noList") }
  const seen = new Set<string>()
  const entries: Entry[] = []
  for (const row of list) {
    if (!row || typeof row !== "object") return { error: t("packs.invalidFile") }
    const { id, pattern, hint, max, enabled } = row as {
      id?: unknown
      pattern?: unknown
      hint?: unknown
      max?: unknown
      enabled?: unknown
    }
    if (typeof id !== "string" || !id.trim() || seen.has(id) || typeof pattern !== "string" || !pattern.trim())
      return { error: t("packs.invalidFile") }
    seen.add(id)
    entries.push({
      id,
      pattern,
      ...(typeof hint === "string" && hint.trim() ? { hint } : {}),
      ...(typeof max === "number" && Number.isFinite(max) && max >= 0 ? { max } : {}),
      ...(typeof enabled === "boolean" ? { enabled } : {}),
    })
  }
  return { entries }
}
/** The file's text for a list: one entry per line, so a diff reads. */
export const serializeLexicon = (entries: readonly Entry[]): string => JSON.stringify(entries, null, 2) + "\n"
/** Append entries, preserving duplicate patterns and assigning fresh IDs on a collision. */
export const mergeLexicon = (mine: readonly Entry[], theirs: readonly Entry[]): Entry[] => {
  const have = new Set(mine.map((e) => e.id))
  return [
    ...mine,
    ...theirs.map((entry) => {
      let id = entry.id
      while (have.has(id)) id = newId("lex")
      have.add(id)
      return { ...entry, id }
    }),
  ]
}
