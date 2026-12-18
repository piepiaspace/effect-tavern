import type { StageStep, StageEvent, StageBudget } from "@effect-tavern/provider/src/stage.ts"
// The Inspect projection: one turn as a chain of lines (`chain`), each naming what the detail beside it draws. `rows`
// marks the last narrate of a stopped turn and groups record calls (settlement followed by theaters).
// Tool steps sit below their call. The last record line is what the node keeps, so it stands without calls too (they go past the story's last 200 nodes). `drafted` reads a settlement's
// answer as the values it wrote, by the fields' names. `regions` splits a request at its cache breakpoints: the head (byte-stable),
// the folded summary, recent history, this turn's input; a request without breakpoints is all input. Token counts are
// per call (what the provider reports); a region's size is its characters.
import type { Turn } from "@effect-tavern/runtime/src/journal.ts"
import type { Asked, Event, Phase } from "@effect-tavern/runtime/src/session.ts"
import type { Degraded } from "@effect-tavern/runtime/src/stage-state.ts"
import type { JsonPatchOp } from "@effect-tavern/runtime/src/state.ts"
import { tokensToPointer } from "@effect-tavern/runtime/src/state.ts"
import type { Line as DecisionLine } from "@effect-tavern/runtime/src/decision.ts"
import { directed, directRole, type Directed, type DirectRole } from "./inspect-direct.ts"
export { directed, directRole, type Directed, type DirectRole }

export type Call = Extract<Event, { kind: "call" }>
export type Message = Call["msgs"][number]
export type Status = "ok" | "stopped" | "failed"
export interface Row {
  phase: Phase
  status: Status
  call: Call
}

export const rows = (calls: readonly Call[], turn: Pick<Turn, "proseStatus">): Row[] => {
  const lastNarrate = calls.findLastIndex((c) => c.phase === "narrate")
  return calls.map((c, i) => {
    const native = nativeTrace(c.out)
    // a call that failed (its `fault`; a fast pass's failure is an escalation, not the stage's) is the turn's last
    const status: Status =
      c.fault && c.via !== "decision"
        ? "failed"
        : native?.status === "cancelled"
          ? "stopped"
          : native && native.status !== "completed"
            ? "failed"
            : i === lastNarrate && turn.proseStatus === "stopped"
              ? "stopped"
              : "ok"
    return { phase: c.phase, status, call: c }
  })
}

/** What a line stands for, and the detail draws. */
export type Subject =
  | { kind: "input" }
  | { kind: "untold" }
  | { kind: "notes" }
  | { kind: "record"; rows: Row[]; landed: boolean } // landed: its detail is what the node keeps
  | { kind: "call"; row: Row; ord?: number; role?: DirectRole }
  | { kind: "step"; row: Row; step: StageStep }
export interface Line {
  id: string // stable as calls are filed: their place in the trace
  of: Subject
  kids?: Line[]
}
/** The turn's lines in order. `landed`: the node keeps something; `untold`: hooks are left. */
export const chain = (rs: readonly Row[], has: { landed: boolean; untold: boolean; notes?: boolean }): Line[] => {
  const ords = ordinals(rs)
  const call = (row: Row): Line => {
    const i = rs.indexOf(row)
    const id = `call:${i}`
    const steps = nativeTrace(row.call.out)?.steps.filter((s) => s.calls.length || reasoning(s) || said(s)) ?? []
    const role = directRole(row)
    return {
      id,
      of: {
        kind: "call",
        row,
        ...(ords[i] !== undefined && { ord: ords[i] }),
        ...(role !== undefined && { role }),
      },
      ...(steps.length && {
        kids: steps.map((step): Line => ({ id: `${id}:${step.index}`, of: { kind: "step", row, step } })),
      }),
    }
  }
  const out: Line[] = [{ id: "input", of: { kind: "input" } }]
  for (const row of rs) {
    const last = out.at(-1)!.of
    if (row.phase === "record") {
      if (last.kind === "record") last.rows.push(row)
      else out.push({ id: `record:${rs.indexOf(row)}`, of: { kind: "record", rows: [row], landed: false } })
    } else out.push(call(row))
  }
  const end = out.findLast((line) => line.of.kind === "record")?.of
  if (end?.kind === "record") end.landed = true
  else if (has.landed) out.push({ id: "record", of: { kind: "record", rows: [], landed: true } })
  for (const line of out) {
    if (line.of.kind === "record")
      line.of.rows.sort(
        (a, b) => Number(!!a.call.product) - Number(!!b.call.product) || (a.call.at ?? 0) - (b.call.at ?? 0),
      )
    if (line.of.kind === "record" && line.of.rows.length) line.kids = line.of.rows.map(call)
  }
  for (const kind of ["untold", "notes"] as const) if (has[kind]) out.push({ id: kind, of: { kind } })
  return out
}
/** Every line, parents before their children. */
export const flat = (lines: readonly Line[]): Line[] => lines.flatMap((l) => [l, ...flat(l.kids ?? [])])
/** The line a turn opens on: what it recorded, else its last prose, else the player's input. */
export const landing = (lines: readonly Line[]): string =>
  (
    lines.findLast((l) => l.of.kind === "record") ??
    flat(lines).findLast((l) => l.of.kind === "call" && l.of.row.phase === "narrate")
  )?.id ?? "input"
/** The branches open at first: all but lookup's steps. */
export const unfolded = (lines: readonly Line[]): string[] =>
  lines.flatMap((l) =>
    !l.kids || (l.of.kind === "call" && l.of.row.phase === "lookup") ? [] : [l.id, ...unfolded(l.kids)],
  )
/** The branches over a line, outermost first. */
export const above = (lines: readonly Line[], id: string): string[] => {
  for (const l of lines) {
    if (l.kids?.some((k) => k.id === id)) return [l.id]
    const under = l.kids ? above(l.kids, id) : []
    if (under.length) return [l.id, ...under]
  }
  return []
}

const toolOutputText = (output: unknown): string => {
  if (typeof output === "string") return output
  if (output && typeof output === "object" && "value" in output) {
    const v = output.value
    return typeof v === "string" ? v : (JSON.stringify(v) ?? "")
  }
  return output === undefined ? "" : (JSON.stringify(output) ?? "")
}

const partText = (c: unknown): string => {
  if (!c || typeof c !== "object") return ""
  const rec = c as {
    type?: unknown
    text?: unknown
    toolName?: unknown
    input?: unknown
    output?: unknown
  }
  if ((rec.type === "text" || rec.type === "reasoning") && typeof rec.text === "string") return rec.text
  if (rec.type === "tool-call" && typeof rec.toolName === "string") {
    const args = typeof rec.input === "string" ? rec.input : (JSON.stringify(rec.input ?? {}) ?? "{}")
    return `${rec.toolName}(${args})`
  }
  if (rec.type === "tool-result" && typeof rec.toolName === "string") {
    const out = toolOutputText(rec.output)
    return out || `${rec.toolName}()`
  }
  return typeof rec.text === "string" ? rec.text : ""
}

export const textOf = (m: Message): string =>
  typeof m.content === "string" ? m.content : m.content.map(partText).filter(Boolean).join("\n\n")

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
/** The query as a literal, case-insensitive pattern; `split` with it keeps the matches at the odd indexes. */
export const pattern = (q: string) => new RegExp(`(${escapeRe(q)})`, "gi")
/** Matches of the (literal) query in a text; none for an empty query. */
export const count = (text: string, q: string) => (q ? (text.match(pattern(q)) ?? []).length : 0)

const isBreakpoint = (m: Message): boolean =>
  (m.providerOptions as { anthropic?: { cacheControl?: unknown } } | undefined)?.anthropic?.cacheControl !== undefined

export interface Region {
  name: "Head" | "Summary" | "History" | "Input"
  msgs: readonly Message[]
  chars: number
  breakpoint: boolean // the region ends on a cache breakpoint: everything up to here is the cached prefix
}
const NAMES: Record<number, Region["name"][]> = {
  1: ["Input"],
  2: ["Head", "Input"],
  3: ["Head", "History", "Input"],
  4: ["Head", "Summary", "History", "Input"],
}
export const regions = (msgs: readonly Message[]): Region[] => {
  const chunks: Message[][] = [[]]
  for (const m of msgs) {
    chunks.at(-1)!.push(m)
    if (isBreakpoint(m)) chunks.push([])
  }
  if (chunks.at(-1)!.length === 0) chunks.pop() // a request ending on a breakpoint: no input region
  const names = NAMES[chunks.length] ?? NAMES[4]
  return chunks.map((c, i) => ({
    name: names[Math.min(i, names.length - 1)],
    msgs: c,
    chars: c.reduce((n, m) => n + textOf(m).length, 0),
    breakpoint: isBreakpoint(c.at(-1)!),
  }))
}

export interface Totals {
  calls: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  ms: number
}
/** The time calls took together: those that ran side by side (the settlement and the theaters) count once. Their sum
 *  when one of them does not say when it started. */
export const busy = (calls: readonly Call[]): number => {
  if (calls.some((c) => c.at === undefined)) return calls.reduce((n, c) => n + c.ms, 0)
  let ms = 0
  let end = -Infinity
  for (const c of [...calls].sort((a, b) => a.at! - b.at!)) {
    ms += Math.max(0, c.at! + c.ms - Math.max(c.at!, end))
    end = Math.max(end, c.at! + c.ms)
  }
  return ms
}
/** One turn's totals. */
export const totals = (calls: readonly Call[]): Totals => {
  const t: Totals = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ms: 0 }
  for (const c of calls) {
    t.calls++
    t.input += c.usage.input
    t.output += c.usage.output
    t.cacheRead += c.usage.cacheRead
    t.cacheWrite += c.usage.cacheWrite
  }
  t.ms = busy(calls)
  return t
}

/** A row's matches of the query in its request: its messages, and the delivery tool's description (under the wrap the
 *  story context is there, #220). */
const requestHits = (r: Row, q: string): number =>
  r.call.msgs.reduce((n, m) => n + count(textOf(m), q), 0) + (r.call.tool ? count(r.call.tool.description, q) : 0)
/** A row's matches of the query: its request's messages and its answer when that is prose (marked in the detail too). */
export const rowHits = (r: Row, q: string): number =>
  requestHits(r, q) + (typeof r.call.out === "string" ? count(r.call.out, q) : 0)
/** What a step's detail shows of a value: a text as it is, the rest as JSON. */
export const shownValue = (v: unknown): string => (typeof v === "string" ? v : (JSON.stringify(v, null, 2) ?? ""))
/** A line's own matches, those its detail marks. */
export const lineHits = (l: Line, q: string): number => {
  if (!q) return 0
  if (l.of.kind === "call") return rowHits(l.of.row, q)
  if (l.of.kind !== "step") return 0
  const { step } = l.of
  return [
    reasoning(step),
    said(step),
    ...step.calls.flatMap((c) => {
      const rc = runCodeDetail(c)
      if (!rc) return [shownValue(c.input), shownResult(c)]
      return [rc.code, rc.console.join("\n"), rc.error ?? (rc.value !== undefined ? shownValue(rc.value) : "")]
    }),
  ].reduce((n, text) => n + count(text, q), 0)
}
/** A line's matches and those of the lines under it. */
export const allHits = (l: Line, q: string): number =>
  (l.kids ?? []).reduce((n, k) => n + allHits(k, q), lineHits(l, q))
/** The view an opened row lands on: the request when the query hits there, otherwise the result. */
export const defaultView = (r: Row, q: string): "result" | "prompt" =>
  q && requestHits(r, q) > 0 ? "prompt" : "result"

/** Successful, exhausted and failed attempts carry steps; cancellation retains incremental events. */
export const nativeTrace = (
  out: unknown,
):
  | { steps: readonly StageStep[]; status: string; reason?: string; degraded?: string; budget?: StageBudget }
  | undefined => {
  if (!out || typeof out !== "object" || !("status" in out)) return undefined
  const value = out as {
    status: string
    reason?: string
    degraded?: Degraded
    budget?: StageBudget
    trace?: StageStep[]
    events?: StageEvent[]
  }
  if (value.trace) return { ...value, steps: value.trace }
  if (!value.events) return undefined
  const steps = new Map<number, StageStep>()
  for (const event of value.events) {
    if (event.kind === "end") continue
    const step = steps.get(event.step) ?? { index: event.step, messages: [], calls: [] }
    if (event.kind === "request") step.messages = event.messages
    if (event.kind === "response") {
      step.response = event.messages
      step.usage = event.usage
      step.finishReason = event.finishReason
    }
    if (event.kind === "tool") step.calls.push(event.call)
    steps.set(event.step, step)
  }
  return { ...value, steps: [...steps.values()] }
}

const commitPayload = (c: StageStep["calls"][number]): { readonly value: unknown } | undefined =>
  c.name === "commit" && c.result.ok && isObj(c.result.value) && c.result.value["kind"] === "commit"
    ? { value: c.result.value["value"] }
    : undefined

/** A tool call's result as its step shows it: the refusal in full, a write's bare acknowledgement as nothing. */
export const shownResult = (c: StageStep["calls"][number]): string => {
  if (!c.result.ok) return `${c.result.code}\n${c.result.message}`
  const committed = commitPayload(c)
  if (committed) return JSON.stringify(committed.value) === JSON.stringify(c.input) ? "" : shownValue(committed.value)
  const v = c.result.value as { changed?: unknown } | undefined
  return v?.changed === true ? "" : shownValue(c.result.value)
}
const partsOf = (step: StageStep, type: "reasoning" | "text"): string =>
  (step.response ?? [])
    .filter((m) => m.role === "assistant")
    .flatMap((m) =>
      typeof m.content === "string"
        ? type === "text"
          ? [m.content]
          : []
        : m.content.flatMap((p) => (p.type === type ? [partText(p)] : [])),
    )
    .join("\n\n")
    .trim()
/** What the model thought in a step, when the provider sent it back. */
export const reasoning = (step: StageStep): string => partsOf(step, "reasoning")
/** What the model wrote in a step beside its tool calls. */
export const said = (step: StageStep): string => partsOf(step, "text")
/** The refused tool calls a finished stage got past; a stage that failed is red itself. */
export const recovered = (r: Row): number =>
  r.status === "ok"
    ? (nativeTrace(r.call.out)?.steps.reduce((n, s) => n + s.calls.filter((c) => !c.result.ok).length, 0) ?? 0)
    : 0

/** What a settlement returned (runtime scene.ts `record`): baked RFC 6902 patches (Code Mode) or a sparse state draft
 *  (`calls.obj`), plus the events it named; nothing from one that did not finish. */
export interface Recorded {
  patches?: readonly JsonPatchOp[]
  state?: unknown
  events: readonly string[]
}
/** Unified stage commit payload extractor (covers native and record commits, and historical traces). */
export const committedValue = (out: unknown): unknown => {
  const native = nativeTrace(out)
  if (!native) return out
  if (native.status !== "completed") return undefined
  if (isObj(out) && isObj(out["value"]) && out["value"]["kind"] === "commit") return out["value"]["value"]
  for (let i = native.steps.length - 1; i >= 0; i--) {
    const calls = native.steps[i].calls
    for (let j = calls.length - 1; j >= 0; j--) {
      const committed = commitPayload(calls[j])
      if (committed) return committed.value
      const rc = runCodeDetail(calls[j])
      if (rc?.kind === "commit") return rc.value
    }
  }
  return undefined
}
export const recorded = (r: Row): Recorded | undefined => {
  if (r.phase !== "record" || r.call.product || r.call.via === "decision" || r.call.fault) return undefined
  const val = committedValue(r.call.out)
  if (!isObj(val)) return undefined
  const v = val as { patches?: readonly JsonPatchOp[]; state?: unknown; events?: readonly string[] }
  const patches = Array.isArray(v.patches) ? v.patches : undefined
  return {
    ...(patches !== undefined && { patches }),
    ...(v.state !== undefined && { state: v.state }),
    events: v.events ?? [],
  }
}

/** One value a settlement wrote, by the shown name of its path. */
export interface Delta {
  key: string
  now: unknown
}
const isRow = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
/** The pointers a draft writes: a nested record by its own keys, a list or a scalar whole. */
const leaves = (draft: unknown, tokens: readonly string[] = []): { pointer: string; now: unknown }[] =>
  isRow(draft) && (tokens.length === 0 || Object.keys(draft).length)
    ? Object.entries(draft).flatMap(([k, v]) => leaves(v, [...tokens, k]))
    : [{ pointer: tokensToPointer(tokens), now: draft }]
/** A settlement's draft as what it wrote, each value by its field's shown name. */
export const drafted = (draft: unknown, f: Pick<Facts, "label">): Delta[] =>
  draft === undefined ? [] : leaves(draft).map(({ pointer, now }) => ({ key: f.label(pointer), now }))
/** Real state deltas of a settlement: prefers baked RFC 6902 `patches` (avoiding FullNextState flooding), else sparse `state` draft. */
export const recordedDeltas = (rec: Recorded | undefined, f: Pick<Facts, "label">): Delta[] => {
  if (!rec) return []
  if (rec.patches !== undefined) {
    return rec.patches.map((op) => ({
      key: f.label(op.path),
      now: op.op === "remove" ? null : op.value,
    }))
  }
  return drafted(rec.state, f)
}

// ───────── A row's head and its opened result, as data (inspector.tsx draws) ─────────

/** The ordinal after a stage's name, only when that stage ran more than once in the node; a stage's pre-check
 *  (`via: "decision"`) counts apart from its LLM call, with separate counts for each phase. */
export const ordinals = (rs: readonly Row[]): (number | undefined)[] => {
  const key = (r: Row) => {
    if (r.call.product) return `${r.phase}:product:${r.call.product}`
    if (r.call.via) return `${r.phase}:${r.call.via}`
    const role = directRole(r)
    return role ? `${r.phase}:${role}` : r.phase
  }
  const keys = rs.map(key)
  return keys.map((k, i) => {
    const same = keys.reduce<number[]>((acc, x, j) => (x === k ? (acc.push(j), acc) : acc), [])
    return same.length > 1 ? same.indexOf(i) + 1 : undefined
  })
}
/** Whether the cache slot exists: any call of the turn read or wrote the cache. */
export const cached = (calls: readonly Call[]): boolean =>
  calls.some((c) => c.usage.cacheRead > 0 || c.usage.cacheWrite > 0)
/** The prose's first sentence: cut after the first 。！？!? (with its closing quotes) or at the first newline. */
export const firstSentence = (text: string): string =>
  /^[^\n]*?(?:[。！？!?][”’"'」』）)]*|(?=\n)|$)/.exec(text.trim())![0].trim()

/** An interface word a pill carries; the drawing turns it into the locale's word. */
export type Word = "precheck" | "escalate" | "stopped" | "exhausted" | "failed" | "sentences" | "motifs" | "notes"
export type Tone = "ok" | "bad" | "warn" | "soft"
/** A pill: the card's own text, or an interface word (`n` for its count). */
export interface Pill {
  text?: string
  word?: Word
  n?: number
  tone?: Tone
  hint?: string
}
export interface Digest {
  pills: Pill[]
  note?: string // grey, after the pills
  line?: string // the prose's first sentence, ellipsed by its column
}
export interface Facts {
  product: (id: string) => Asked | undefined
  /** A state path's shown name: the field's `x-label`, else its dot path. */
  label: (pointer: string) => string
}

/** A theater's shown name. */
export const labelOf = (f: Pick<Facts, "product">, id: string): string => f.product(id)?.label ?? id
/** The facts as the calls saw them: a theater as the last of them that asked for it declared it, else as it is now. */
export const asAsked = (rs: readonly Row[], f: Facts): Facts => ({
  ...f,
  product: (id) => rs.flatMap((r) => r.call.asks ?? []).findLast((p) => p.id === id) ?? f.product(id),
})

/** Number of distinct fields a settlement actually wrote. */
const writtenCount = (r: Row, f: Pick<Facts, "label">): number =>
  new Set(recordedDeltas(recorded(r), f).map((d) => d.key)).size
/** Number of distinct delivered resources from a lookup commit. */
const deliveredCount = (cvObj: Record<string, unknown> | undefined): number => {
  if (!cvObj || !Array.isArray(cvObj["deliver"])) return 0
  const ids = new Set<string>()
  for (const id of cvObj["deliver"]) if (typeof id === "string") ids.add(id)
  return ids.size
}
const unescapeAttr = (s: string) =>
  s
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")

/** The polish targets: each sentence as sent (the request's marks, tags, judge names and matched hits, when the trace carries it) and as it came back. */
export const polishPairs = (
  call: Call,
): { id: string; before?: string; after: string; tags: string[]; judges: string[]; hits: string[] }[] => {
  const sent = new Map(
    call.msgs.flatMap((m) =>
      [...textOf(m).matchAll(/<target id="(hit-\d+)"([^>]*)>(.*?)<\/target>/gs)].map(([, id, attrs, body]) => {
        const tagMatch = attrs.match(/\btags="([^"]*)"/)
        const judgesMatch = attrs.match(/\bjudges="([^"]*)"/)
        const hitsMatch = attrs.match(/\bhits="([^"]*)"/)
        const tags = tagMatch?.[1] ? tagMatch[1].split(",").filter(Boolean) : []
        const judges = judgesMatch?.[1] ? unescapeAttr(judgesMatch[1]).split("、").filter(Boolean) : []
        const hits = hitsMatch?.[1]
          ? unescapeAttr(hitsMatch[1])
              .split("、")
              .filter((h) => Boolean(h) && !judges.includes(h))
          : []
        return [id, { body, tags, judges, hits }] as const
      }),
    ),
  )
  return Object.entries((call.out ?? {}) as Record<string, unknown>).map(([id, after]) => {
    const meta = sent.get(id)
    return {
      id,
      ...(meta !== undefined && { before: meta.body }),
      after: String(after),
      tags: meta?.tags ?? [],
      judges: meta?.judges ?? [],
      hits: meta?.hits ?? [],
    }
  })
}
/** The pre-check's reading (runtime decision.ts `decisionPass`, one shape for every stage): one line per question
 *  with its probability (null: none came back), the option a choice took, a score on its scale, the thresholds when
 *  not the stage's own; and what lookup delivered. Lookup's lines are its whole catalog: only the highest-ranked show,
 *  each delivered one marked. */
export const precheck = (
  out: unknown,
  phase: string,
): {
  lines: DecisionLine[]
  escalate: boolean
  delivered: string[]
  error?: string
} => {
  const o = (out ?? {}) as {
    lines?: DecisionLine[]
    verdict?: string
    error?: string
    delivered?: string[]
  }
  const delivered = o.delivered ?? []
  const lines = (o.lines ?? []).map(({ label, p, read, band, choice, score }): DecisionLine => ({
    label,
    p: p ?? null,
    ...(read && { read: true as const }),
    ...(band && { band }),
    ...(choice !== undefined && { choice }),
    ...(score && { score }),
  }))
  return {
    // the runtime marks the delivered lines itself (by id: two units may share a title)
    lines: phase === "lookup" ? lines.sort((a, b) => (b.p ?? -1) - (a.p ?? -1)).slice(0, RANKED) : lines,
    escalate: o.verdict === "escalate",
    delivered,
    ...(o.error !== undefined && { error: o.error }),
  }
}
// ponytail: a screen of lines; the stored row keeps them all (JSON view)
const RANKED = 12

const abnormal = (status: string): Pill | undefined =>
  status === "cancelled"
    ? { word: "stopped", tone: "warn" }
    : status === "budget_exhausted"
      ? { word: "exhausted", tone: "warn" }
      : status === "failed"
        ? { word: "failed", tone: "bad" }
        : undefined
export const digest = (r: Row, f: Facts): Digest => {
  const out = r.call.out
  const native = nativeTrace(out)
  // a call that failed has no answer: the row says so, and the page words the fault (inspector.tsx)
  if (!native && r.call.fault && r.call.via !== "decision") return { pills: [{ word: "failed", tone: "bad" }] }
  if (r.call.via === "decision") {
    const x = precheck(out, r.phase)
    return {
      pills: [
        { word: "precheck", ...(x.error !== undefined && { tone: "bad" as const, hint: x.error }) },
        ...(x.escalate ? [{ word: "escalate" as const }] : []),
        ...(x.delivered.length ? [{ text: String(x.delivered.length) }] : []),
      ],
    }
  }
  const bad = native ? abnormal(native.degraded ? "budget_exhausted" : native.status) : undefined
  const cv = committedValue(out)
  const cvObj = isObj(cv) ? cv : undefined
  switch (r.phase) {
    case "lookup": {
      const n = deliveredCount(cvObj)
      return { pills: [...(bad ? [bad] : []), ...(n ? [{ text: String(n) }] : [])] }
    }
    case "direct": {
      const d = directed(r)
      const summary = d?.handoff
      const counts = (["motifs", "notes"] as const).flatMap((word) => {
        const n = d?.[word]?.length
        return n ? [{ word, n }] : []
      })
      return { pills: [...(bad ? [bad] : []), ...counts], ...(summary && { line: firstSentence(summary) }) }
    }
    case "narrate": {
      return {
        pills: r.status === "stopped" ? [{ word: "stopped", tone: "warn" }] : [],
        line: firstSentence(typeof out === "string" ? out : ""),
      }
    }
    case "record": {
      if (!r.call.product) {
        const n = writtenCount(r, f)
        return { pills: [...(bad ? [bad] : []), ...(n ? [{ text: String(n) }] : [])] }
      }
      const value = cvObj?.[r.call.product]
      if (typeof value === "string" && value.trim()) return { pills: [], line: firstSentence(value) }
      return { pills: Array.isArray(value) && value.length ? [{ text: String(value.length) }] : [] }
    }
    case "polish":
      return { pills: [{ word: "sentences", n: polishPairs(r.call).filter((x) => x.before !== x.after).length }] }
    default:
      return { pills: bad ? [bad] : [] }
  }
}

export interface RunCodeBridgeCall {
  readonly name: string
  readonly status: "ok" | "error" | "cancelled"
  readonly ms: number
}

export interface RunCodeStepView {
  readonly code: string
  readonly kind?: "inspect" | "commit"
  readonly value?: unknown
  readonly calls: readonly RunCodeBridgeCall[]
  readonly console: readonly string[]
  readonly decideUsage?: Call["usage"]
  readonly error?: string
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const parseSandboxMeta = (
  raw: unknown,
): {
  calls: RunCodeBridgeCall[]
  console: string[]
  decideUsage?: Call["usage"]
} => {
  const sb = isObj(raw) ? raw : undefined
  const rawCalls = Array.isArray(sb?.["calls"]) ? sb["calls"] : []
  const calls: RunCodeBridgeCall[] = rawCalls.flatMap((x) =>
    isObj(x) && typeof x["name"] === "string" && typeof x["ms"] === "number"
      ? [
          {
            name: x["name"],
            status: x["status"] === "error" || x["status"] === "cancelled" ? x["status"] : "ok",
            ms: x["ms"],
          },
        ]
      : [],
  )
  const consoleLines = Array.isArray(sb?.["console"])
    ? sb["console"].filter((line): line is string => typeof line === "string")
    : []
  const du = isObj(sb?.["decideUsage"]) ? (sb["decideUsage"] as unknown as Call["usage"]) : undefined
  return { calls, console: consoleLines, ...(du && { decideUsage: du }) }
}

/** Extract structured sandbox script, bridge calls, console output, and decide usage from a `run_code` tool trace. */
export const runCodeDetail = (c: StageStep["calls"][number]): RunCodeStepView | undefined => {
  if (c.name !== "run_code") return undefined
  const code = isObj(c.input) && typeof c.input["code"] === "string" ? c.input["code"] : ""
  if (!c.result.ok) return { code, ...parseSandboxMeta(c.result.detail), error: c.result.message }
  const val = c.result.value
  const probe = isObj(c.result.detail) && c.result.detail["probe"] === true
  const wrapped =
    isObj(val) &&
    (probe
      ? val["kind"] === "inspect" &&
        Object.hasOwn(val, "value") &&
        Object.keys(val).every((k) => k === "kind" || k === "value")
      : val["kind"] === "inspect" || val["kind"] === "commit")
  return {
    code,
    kind: wrapped && val["kind"] === "commit" ? "commit" : "inspect",
    value: wrapped ? val["value"] : val,
    ...parseSandboxMeta(c.result.detail ?? (isObj(val) ? val["sandbox"] : undefined)),
  }
}

/** One item of a tool step's line: a `run_code` step, or any other tool. */
export type Op =
  | { kind: "code"; mode?: "inspect" | "commit"; calls: number; error?: string }
  | { kind: "op"; verb: string; error?: string }
export const stepOps = (step: StageStep): Op[] =>
  step.calls.flatMap((c): Op[] => {
    const error = c.result.ok ? undefined : c.result.code
    const e = error === undefined ? {} : { error }
    if (c.name === "run_code") {
      const rc = runCodeDetail(c)
      return [{ kind: "code", ...(rc?.kind && { mode: rc.kind }), calls: rc?.calls.length ?? 0, ...e }]
    }
    return [{ kind: "op", verb: c.name, ...e }]
  })
