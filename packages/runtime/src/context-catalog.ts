import type { Source } from "./context.ts"
import type { ExecutionMode } from "./plan.ts"
import { sectionTitle } from "./lore.ts"

export interface CatalogLabel {
  evidence?: { readonly sourceId: string; readonly quote: string }
  resourceId: string
  title: string
  summary?: string
}
export interface Unit extends CatalogLabel {
  judge?: string // an unread face's author criterion (decision.ts asks it in place of the title)
  resident?: boolean
  sections?: readonly CatalogLabel[]
}

/** Entries group the leads by parent. Priority records only IDs the caller selected explicitly. */
export interface Suggestions {
  readonly entries: ReadonlyMap<string, Unit>
  readonly priority: ReadonlyMap<string, number>
}

/** The first screen shows the whole pool when possible. A partial catalog keeps suggestions,
 *  author criteria (which are never indexed) and input matches together with their parent context. */
export type Catalog =
  | { complete: true; units: Unit[] }
  | {
      complete: false
      counts: Partial<Record<Source, number>>
      suggested?: Unit[]
      judged: Unit[]
      matched: Unit[]
      other?: Unit[]
    }
// Catalog budgets limit the slow prompt display. Decision requests have separate limits in lookup-triage.ts.
const CATALOG_UNITS = 256
/** A direct lookup sees only what this lists, so it holds 240 entries with 100-character summaries (#366). The agent
 *  loop searches for the rest and stays short, as each of its steps resends the list. */
export const CATALOG_CHARS: Record<ExecutionMode, number> = { direct: 36_000, agent: 7_600 }
const headOf = (u: { title: string; summary?: string }) => [u.title, u.summary].filter(Boolean).join(" — ")
/** The bar ends the ID: with only a space there, models copy the title into the resource ID. */
const catalogLine = ({ resourceId, evidence }: CatalogLabel, detail: string) => {
  const hint = evidence ? ` [from ${evidence.sourceId}] ${JSON.stringify(evidence.quote)}` : ""
  return resourceId + (detail ? ` | ${detail}` : "") + hint
}
const faceLine = (u: Unit) =>
  catalogLine(
    u,
    [headOf(u), u.resident ? "(resident: sections only)" : u.judge && `[judge: ${u.judge}]`].filter(Boolean).join(" "),
  )
const sectionLine = (u: Unit, x: CatalogLabel) => `  ${catalogLine(x, sectionTitle(u.title, x.title))}`
const lineOf = (u: Unit) => [faceLine(u), ...(u.sections ?? []).map((x) => sectionLine(u, x))].join("\n")
const suggestedHeading = "Suggested entries:"
const judgedHeading = "With a judge:"
const matchedHeading = "Matching <input>:"
const otherHeading = "Other entries:"
/** The catalog as the LLM loop's first request reads it (and `card view --stage lookup`). */
export const catalogBlock = (c: Catalog) =>
  c.complete
    ? [`Available (${c.units.length}, complete):`, ...c.units.map(lineOf)].join("\n")
    : [
        `${Object.values(c.counts).reduce((n, x) => n + x, 0)} entries available, too many to list. By source: ${Object.entries(
          c.counts,
        )
          .map(([s, n]) => `${n} from ${s}`)
          .join(", ")}`,
        ...(c.suggested?.length ? [suggestedHeading, ...c.suggested.map(lineOf)] : []),
        ...(c.judged.length ? [judgedHeading, ...c.judged.map(lineOf)] : []),
        ...(c.matched.length ? [matchedHeading, ...c.matched.map(lineOf)] : []),
        ...(c.other?.length ? [otherHeading, ...c.other.map(lineOf)] : []),
      ].join("\n")

/** Include the newline before each line. Keep a section and its parent together. */
const fitRow = (unit: Unit, budget: number) => {
  let cost = faceLine(unit).length + 1
  if (cost > budget) return
  const sections: CatalogLabel[] = []
  for (const section of unit.sections ?? []) {
    const size = sectionLine(unit, section).length + 1
    if (cost + size > budget) break
    sections.push(section)
    cost += size
  }
  if (unit.sections?.length && !sections.length) return
  return { cost, unit: unit.sections ? { ...unit, sections } : unit }
}

/** Fit complete rows, including their unread sections, in the rendered character budget. */
export const buildCatalog = (
  all: Unit[],
  execution: ExecutionMode,
  pool: () => readonly { source: Source }[],
  matches: () => Unit[],
  leads?: Suggestions,
): Catalog => {
  const suggested = leads?.entries
  const limit = CATALOG_CHARS[execution]
  const n = all.reduce((n, u) => n + (u.resident ? 0 : 1) + (u.sections?.length ?? 0), 0)
  if (n <= CATALOG_UNITS) {
    const ordered = suggested?.size ? [...suggested.values(), ...all.filter((u) => !suggested.has(u.resourceId))] : all
    const full = { complete: true as const, units: ordered }
    if (catalogBlock(full).length <= limit) return full
  }
  const counts: Partial<Record<Source, number>> = {}
  for (const r of pool()) counts[r.source] = (counts[r.source] ?? 0) + 1
  const partial: Catalog = { complete: false, counts, judged: [], matched: [] }
  let room = limit - catalogBlock(partial).length
  const shown = new Set<string>()
  const fit = (heading: string, candidates: Iterable<Unit>, rows: Unit[] = [], budget = room) => {
    for (const unit of candidates) {
      if (shown.has(unit.resourceId)) continue
      const overhead = rows.length ? 0 : heading.length + 1
      const row = fitRow(unit, budget - overhead)
      if (!row) continue
      budget -= overhead + row.cost
      room -= overhead + row.cost
      shown.add(unit.resourceId)
      rows.push(row.unit)
    }
    return rows
  }
  const judged = all.filter((u) => u.judge)
  if (leads && suggested?.size) {
    const ranked = new Map<string, Unit>()
    for (const [id, unit] of suggested) {
      // A section lead needs its parent for context. Only an explicit parent lead invites siblings.
      ranked.set(
        id,
        unit.sections && !leads.priority.has(id)
          ? { ...unit, sections: unit.sections.filter((s) => leads.priority.has(s.resourceId)) }
          : unit,
      )
    }
    // A judge is absent from search. Only the prefix guaranteed to fit ahead of the reserve
    // can safely skip it. A judged lead further down may never make the first screen.
    if (judged.length) {
      const reserve = Math.floor(limit / 3)
      let guaranteed = room - reserve - suggestedHeading.length - 1
      const visible = new Set<string>()
      for (const unit of ranked.values()) {
        const row = fitRow(unit, guaranteed)
        if (!row) break
        guaranteed -= row.cost
        visible.add(unit.resourceId)
      }
      const unseen = judged.filter((u) => !visible.has(u.resourceId)).map((u) => ranked.get(u.resourceId) ?? u)
      fit(judgedHeading, unseen, partial.judged, reserve)
    }
    partial.suggested = fit(suggestedHeading, ranked.values())
  }
  fit(judgedHeading, judged, partial.judged)
  partial.matched = fit(matchedHeading, matches())
  // A passage can tip an otherwise complete catalog just past the limit. Preserve the other rows that fit.
  if (suggested?.size && n <= CATALOG_UNITS) partial.other = fit(otherHeading, all)
  return partial
}
