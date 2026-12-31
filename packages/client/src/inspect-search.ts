// Inspector search hit counting and single-pass indexing with WeakMap-cached searchable text.
import type { LoopStep } from "@effect-tavern/provider/src/tool-events.ts"
import type { Line } from "./inspect-chain.ts"
import {
  committedValue,
  pattern,
  reasoning,
  runCodeDetail,
  said,
  shownResult,
  shownValue,
  textOf,
  type Call,
  type Row,
} from "./inspect.ts"

const countWith = (text: string, re: RegExp): number => (text ? (text.match(re) ?? []).length : 0)

const callTextsCache = new WeakMap<Call, { readonly request: readonly string[]; readonly answer: string | undefined }>()
const callTexts = (call: Call) => {
  const cached = callTextsCache.get(call)
  if (cached !== undefined) return cached
  const request: string[] = []
  for (const m of call.msgs) {
    const text = textOf(m)
    if (text) request.push(text)
  }
  if (call.tool?.description) request.push(call.tool.description)
  const value = committedValue(call.out)
  const entry = { request, answer: typeof value === "string" && value ? value : undefined }
  callTextsCache.set(call, entry)
  return entry
}

const stepTextsCache = new WeakMap<LoopStep, readonly string[]>()
const stepTexts = (step: LoopStep): readonly string[] => {
  const cached = stepTextsCache.get(step)
  if (cached !== undefined) return cached
  const texts: string[] = []
  const r = reasoning(step)
  if (r) texts.push(r)
  const s = said(step)
  if (s) texts.push(s)
  for (const c of step.calls) {
    const rc = runCodeDetail(c)
    if (!rc) {
      const input = shownValue(c.input)
      if (input) texts.push(input)
      const result = shownResult(c)
      if (result) texts.push(result)
    } else {
      if (rc.code) texts.push(rc.code)
      if (rc.console.length) texts.push(rc.console.join("\n"))
      const tail = rc.error ?? (rc.value !== undefined ? shownValue(rc.value) : "")
      if (tail) texts.push(tail)
    }
  }
  stepTextsCache.set(step, texts)
  return texts
}

const countTexts = (texts: readonly string[], re: RegExp): number => {
  let n = 0
  for (const text of texts) n += countWith(text, re)
  return n
}

/** A row's matches of the query in its request: its messages, and the delivery tool's description (under the wrap the
 *  story context is there, #220). */
const requestHits = (r: Row, q: string): number => (q ? countTexts(callTexts(r.call).request, pattern(q)) : 0)
/** A row's matches of the query: its request's messages and its answer when that is prose (marked in the detail too). */
export const rowHits = (r: Row, q: string): number => {
  if (!q) return 0
  const re = pattern(q)
  const { request, answer } = callTexts(r.call)
  return countTexts(request, re) + (answer ? countWith(answer, re) : 0)
}
const lineHitsWith = (l: Line, re: RegExp): number => {
  if (l.of.kind === "call") {
    const { request, answer } = callTexts(l.of.row.call)
    return countTexts(request, re) + (answer ? countWith(answer, re) : 0)
  }
  if (l.of.kind !== "step") return 0
  return countTexts(stepTexts(l.of.step), re)
}
/** A line's own matches, those its detail marks. */
export const lineHits = (l: Line, q: string): number => (q ? lineHitsWith(l, pattern(q)) : 0)
/** A line's matches and those of the lines under it. */
export const allHits = (l: Line, q: string): number => {
  if (!q) return 0
  const re = pattern(q)
  const walk = (node: Line): number => (node.kids ?? []).reduce((n, k) => n + walk(k), lineHitsWith(node, re))
  return walk(l)
}
/** The view an opened row lands on: the request when the query hits there, otherwise the result. */
export const defaultView = (r: Row, q: string): "result" | "prompt" =>
  q && requestHits(r, q) > 0 ? "prompt" : "result"

export interface HitIndex {
  readonly own: ReadonlyMap<string, number>
  readonly all: ReadonlyMap<string, number>
  readonly request: ReadonlySet<string>
  readonly first: Line | undefined
}

const EMPTY_HITS: HitIndex = {
  own: new Map(),
  all: new Map(),
  request: new Set(),
  first: undefined,
}

/** Index a turn's lines once per query: own counts, subtree totals, first matching line, and call request-hit flags. */
export const indexHits = (lines: readonly Line[], q: string): HitIndex => {
  if (!q) return EMPTY_HITS
  const re = pattern(q)
  const own = new Map<string, number>()
  const all = new Map<string, number>()
  const request = new Set<string>()
  let first: Line | undefined
  const walk = (line: Line): number => {
    let ownCount = 0
    if (line.of.kind === "call") {
      const texts = callTexts(line.of.row.call)
      const req = countTexts(texts.request, re)
      if (req > 0) request.add(line.id)
      ownCount = req + (texts.answer ? countWith(texts.answer, re) : 0)
    } else if (line.of.kind === "step") {
      ownCount = countTexts(stepTexts(line.of.step), re)
    }
    if (ownCount > 0) {
      own.set(line.id, ownCount)
      if (first === undefined) first = line
    }
    let total = ownCount
    if (line.kids) {
      for (const kid of line.kids) total += walk(kid)
    }
    if (total > 0) all.set(line.id, total)
    return total
  }
  for (const line of lines) walk(line)
  return { own, all, request, first }
}
