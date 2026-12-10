// One token-budget boundary drives the narrator transcript, fact ledger and window-resident deliveries.
// The folded prefix may carry a summary built from discrete turn events.
import type { Msg } from "./fragment.ts"
import { prose, type Turn } from "./journal.ts"

export const factsOf = (t: Turn): readonly string[] => t.events

export const boundaryIndex = (path: readonly Turn[]) =>
  Math.max(
    0,
    path.findLastIndex((t) => t.boundary === true),
  )
export const epoch = (path: readonly Turn[]) => path.slice(boundaryIndex(path))

export interface Summary {
  from: number
  to: number
  text: string
}

export const makeSummaries = () => {
  const table = new Map<string, { sum: Summary; over: readonly Turn[] }>()
  const current = (over: readonly Turn[], path: readonly Turn[]) =>
    over.length <= path.length && over.every((t, i) => t === path[i])
  return {
    compress: (path: readonly Turn[], keepLast: number): Summary | undefined => {
      const range = path.slice(0, Math.max(0, path.length - keepLast))
      if (!range.length) return undefined
      const k = `${range[0].id}-${range[range.length - 1].id}`
      const hit = table.get(k)
      if (hit && current(hit.over, range)) return hit.sum
      const facts = range.flatMap(factsOf)
      if (!facts.length) return undefined
      const s: Summary = { from: range[0].id, to: range[range.length - 1].id, text: `Summary: ${facts.join(" ")}` }
      table.set(k, { sum: s, over: range })
      return s
    },
  }
}

export interface Policy {
  budget: number // estimated tokens (tokens.ts) the unfolded tail may hold
  keep: number // turns the tail always keeps
  block: number // the boundary moves this many turns at a time
}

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

export const folded = (path: readonly Turn[], cost: (t: Turn) => number, p: Policy) => {
  const cap = Math.max(0, Math.floor((path.length - p.keep) / p.block) * p.block)
  let j = path.length
  for (let sum = 0; j > 0 && (sum += cost(path[j - 1])) <= p.budget; j--);
  return Math.min(cap, Math.ceil(j / p.block) * p.block)
}

export const narratorHistory = (path: readonly Turn[], sum?: Summary, start = 0): Msg[] => {
  path = epoch(path).slice(start)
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

export const ledger = (
  path: readonly Turn[],
  eventsOf: (t: Turn) => readonly string[],
  sum: Summary | undefined,
  start: number,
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
                  `${t.input.text} → ${eventsOf(t).join(",") || "-"}; read ${[...new Set(t.read.map((d) => d.id))].join(",") || "-"}`,
              )
              .join("\n")}`,
          } as Msg,
        ]
      : []),
  ]
}
