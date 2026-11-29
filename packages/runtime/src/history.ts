// One token-budget boundary drives the narrator transcript, fact ledger and window-resident deliveries.
// The prefix may also have a summary, built from active chronicle products in resolved order.
import type { Msg } from "./fragment.ts"
import { prose, type Turn } from "./journal.ts"
import { render, type Product } from "./product.ts"

/** Values in resolved product order. Older text products stored a list of sentences per turn. */
export const factsOf = <B>(t: Turn<B>, sources: readonly Product[]) =>
  sources.flatMap((p) => {
    const value = t.products[p.id]
    if (value == null) return []
    if (Array.isArray(value) && (p.shape.kind === "text" || p.shape.kind === "list"))
      return value.filter((s): s is string => typeof s === "string" && !!s)
    const line = render(p.shape, value)
    return line ? [line] : []
  })

export const boundaryIndex = <B>(path: readonly Turn<B>[]) =>
  Math.max(
    0,
    path.findLastIndex((t) => t.boundary === true),
  )
export const epoch = <B>(path: readonly Turn<B>[]) => path.slice(boundaryIndex(path))

export interface Summary {
  from: number
  to: number
  text: string
}
export const makeSummaries = <B>() => {
  // Keyed by range, kept with the turns it was folded from. Ids name a range but not its content: `Log.amend` (setField,
  // demand) replaces a node in place under the same id, as a new object. An entry is served only while every turn it
  // covers is still that same object; an amended one refolds the range and replaces the entry. Checking identity rather
  // than keying on notes covers everything a fold reads off a node (notes, and recall items stored on it) for a pointer
  // compare per turn, and an unchanged log still hits.
  const table = new Map<string, { sum: Summary; over: readonly Turn<B>[]; sources: string }>()
  const current = (over: readonly Turn<B>[], path: readonly Turn<B>[]) =>
    over.length <= path.length && over.every((t, i) => t === path[i])
  return {
    compress: (path: readonly Turn<B>[], keepLast: number, sources: readonly Product[]): Summary | undefined => {
      if (!sources.length) return undefined
      const range = path.slice(0, Math.max(0, path.length - keepLast))
      if (!range.length) return undefined
      const k = `${range[0].id}-${range[range.length - 1].id}`
      const hit = table.get(k)
      const selection = JSON.stringify(sources.map((p) => [p.id, p.shape]))
      if (hit?.sources === selection && current(hit.over, range)) return hit.sum
      const facts = range.flatMap((t) => factsOf(t, sources))
      if (!facts.length) return undefined
      const s: Summary = { from: range[0].id, to: range[range.length - 1].id, text: `Summary: ${facts.join(" ")}` }
      table.set(k, { sum: s, over: range, sources: selection })
      return s
    },
  }
}
export type Summaries<B> = ReturnType<typeof makeSummaries<B>>

export interface Policy {
  budget: number // estimated tokens (tokens.ts) the unfolded tail may hold
  keep: number // turns the tail always keeps
  block: number // the boundary moves this many turns at a time
}
/** The tail budget a narrate model's window leaves: `threshold` of the window (default 50%), less a reserve for the head
 *  (frame, fiction, summary) and the reply; threshold >= 1 disables folding (Infinity). An unknown window defaults to 1M
 *  (1048576). A window too small for the reserve folds all but `keep`. `keep` and `block` do not scale. Rerouting
 *  narrate to another window moves the boundary once, either way; along one window it only grows. */
export const defaultContextTokens = 1_048_576
export const share = 0.5
export const reserve = 8000
export const policyFor = (contextTokens?: number, threshold = share): Policy => {
  const ratio = Number.isFinite(threshold) ? Math.max(0.1, Math.min(1, threshold)) : share
  const window = contextTokens ?? defaultContextTokens
  return {
    budget: ratio >= 1 ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(window * ratio) - reserve),
    keep: 2,
    block: 2,
  }
}
/** §18.4: how many leading turns to fold: the fewest, in whole blocks, that leave the tail's `cost` within the budget,
 *  never fewer than `keep` turns in the tail. A longer path only adds cost to every tail, so the count is monotone
 *  non-decreasing along a path and moves in blocks: the summary is byte-stable between moves. Walks back from the end
 *  and stops at the budget, so a call costs the tail, not the path. */
export const folded = <B>(path: readonly Turn<B>[], cost: (t: Turn<B>) => number, p: Policy) => {
  const cap = Math.max(0, Math.floor((path.length - p.keep) / p.block) * p.block)
  let j = path.length // the smallest j whose tail path[j..] fits
  for (let sum = 0; j > 0 && (sum += cost(path[j - 1])) <= p.budget; j--);
  return Math.min(cap, Math.ceil(j / p.block) * p.block)
}
/** Narrator transcript: past input and prose, never brief/notes/note.
 * Context is injected separately from residentOn(), shared with lookup; history never resolves live resources.
 *  `sum` is the summary the POLICY chose for this path (what `compress` returned); the side table is a cache and a cache
 *  never decides what a view contains, so the view is a function of (path, policy) and identical across branches. */
export const narratorHistory = <B>(path: readonly Turn<B>[], sum?: Summary, start = 0): Msg[] => {
  path = epoch(path).slice(start)
  // A clipped transcript starts at a player turn, even when a bridge has no input.
  if (start > 0) {
    const first = path.findIndex((t) => t.input.text || t.input.note || t.input.invoke?.length)
    path = first < 0 ? [] : path.slice(first)
  }
  return [
    ...(sum
      ? [
          {
            role: "system",
            text: sum.text,
            summaryRange: { from: sum.from, to: sum.to },
            source: { kind: "story", label: "summary", summaryRange: { from: sum.from, to: sum.to } },
          } as Msg,
        ]
      : []),
    ...path.flatMap((t): Msg[] => [
      ...(t.input.text || t.input.note || t.input.invoke?.length
        ? [
            {
              role: "user",
              text: t.input.text.trim() ? t.input.text : "Continue.",
              nodeId: t.id,
              source: { kind: "story", label: "turn.input", nodeId: t.id },
            } as Msg,
          ]
        : []),
      {
        role: "assistant",
        text: prose(t),
        parts: t.reply,
        nodeId: t.id,
        source: { kind: "story", label: "turn.reply", nodeId: t.id },
      },
    ]),
  ]
}

/** Lookup / director / decide: facts only — input, events, read, fired, notes. No prose anywhere. The folded prefix is the narrator's
 *  own summary (its events are already in the state the stage reads), then one line per tail turn. */
export const ledger = <B>(
  path: readonly Turn<B>[],
  eventsOf: (t: Turn<B>) => readonly string[],
  sum: Summary | undefined,
  start: number,
  sources: readonly Product[],
): Msg[] => {
  const tail = epoch(path).slice(start)
  return [
    ...(sum ? [{ role: "system", text: sum.text, summaryRange: { from: sum.from, to: sum.to } } as Msg] : []),
    ...(tail.length
      ? [
          {
            role: "system",
            text: `${tail
              .map(
                (t) =>
                  `${t.input.text} → ${eventsOf(t).join(",") || "-"}; read ${[...new Set(t.read.map((d) => d.id))].join(",") || "-"}; fired ${t.fired.map((d) => d.id).join(",") || "-"}${factsOf(
                    t,
                    sources,
                  )
                    .map((f) => `; ${f}`)
                    .join("")}`,
              )
              .join("\n")}`,
          } as Msg,
        ]
      : []),
  ]
}
