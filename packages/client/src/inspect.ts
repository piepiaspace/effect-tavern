import type { StageStep, StageEvent, StageBudget } from "@effect-tavern/provider/src/stage.ts"
// The Inspect projection: one turn as a chain of lines (`chain`), each naming what the detail beside it draws. `rows`
// names each call's place: a check followed by a narrate failed into the second draft, the last narrate of a stopped
// turn is where the player halted. A stage without a call takes no line. `chain` folds a two-draft turn's narrate and
// check pairs, and one run of record calls (the settlement first, then the theaters in the order they started), each
// into one line over its calls; a tool stage's steps are lines under their call. The last record line is what the node
// keeps, so it stands without calls too (they go past the story's last 200 nodes). `writes` reads a settlement's changes
// as what they wrote over what was there. `regions` splits a request at its cache breakpoints: the head (byte-stable),
// the folded summary, recent history, this turn's input; a request without breakpoints is all input. Token counts are
// per call (what the provider reports); a region's size is its characters.
import type { Turn } from "@effect-tavern/runtime/src/journal.ts"
import type { Asked, Event, Phase } from "@effect-tavern/runtime/src/session.ts"
import type { DomainChange } from "@effect-tavern/runtime/src/world.ts"
import type { Line as DecisionLine } from "@effect-tavern/runtime/src/decision.ts"

export type Call = Extract<Event, { kind: "call" }>
export type Message = Call["msgs"][number]
export type Status = "ok" | "stopped" | "failed"
export interface Row {
  phase: Phase
  status: Status
  call: Call
  draft?: number // narrate and check: which draft; set only when the turn had two
}

export const rows = (calls: readonly Call[], turn: Pick<Turn<unknown>, "end">): Row[] => {
  let draft = 0
  const narrates = calls.filter((c) => c.phase === "narrate").length
  return calls.map((c, i) => {
    const drafting = c.phase === "narrate"
    if (drafting) draft++
    const native = nativeTrace(c.out)
    // a call that failed (its `fault`; a fast pass's failure is an escalation, not the stage's) is the turn's last
    const status: Status =
      c.fault && c.via !== "decision"
        ? "failed"
        : native?.status === "cancelled"
          ? "stopped"
          : native && native.status !== "completed"
            ? "failed"
            : c.phase === "check" && calls[i + 1]?.phase === "narrate"
              ? "failed"
              : drafting && draft === narrates && turn.end === "stopped"
                ? "stopped"
                : "ok"
    const drafted = narrates > 1 && (c.phase === "narrate" || c.phase === "check")
    return { phase: c.phase, status, call: c, ...(drafted && { draft }) }
  })
}

/** What a line stands for, and the detail draws. */
export type Subject =
  | { kind: "input" }
  | { kind: "untold" }
  | { kind: "draft"; draft: number; rows: Row[]; failed: boolean } // failed: the draft was discarded
  | { kind: "record"; rows: Row[]; landed: boolean } // landed: its detail is what the node keeps
  | { kind: "call"; row: Row; nth: number; ord?: number } // nth: its place among the calls of its stage
  | { kind: "step"; row: Row; step: StageStep }
export interface Line {
  id: string // stable as calls are filed: their place in the trace
  of: Subject
  kids?: Line[]
}
/** The turn's lines in order. `landed`: the node keeps something; `untold`: hooks are left. */
export const chain = (rs: readonly Row[], has: { landed: boolean; untold: boolean }): Line[] => {
  const ords = ordinals(rs)
  const call = (row: Row): Line => {
    const i = rs.indexOf(row)
    const id = `call:${i}`
    const steps = nativeTrace(row.call.out)?.steps.filter((s) => s.calls.length || reasoning(s) || said(s)) ?? []
    return {
      id,
      of: {
        kind: "call",
        row,
        // decide's nth reads the nth beat: a decision pre-check in front of its call is not one
        nth: rs.slice(0, i).filter((x) => x.phase === row.phase && x.call.via !== "decision").length,
        ...(ords[i] !== undefined && row.draft === undefined && { ord: ords[i] }), // a draft's line has its number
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
    } else if (row.draft === undefined) out.push(call(row))
    else if (last.kind === "draft" && last.draft === row.draft) {
      last.rows.push(row)
      last.failed ||= row.status !== "ok"
    } else
      out.push({
        id: `draft:${row.draft}`,
        of: { kind: "draft", draft: row.draft, rows: [row], failed: row.status !== "ok" },
      })
  }
  const end = out.at(-1)!.of
  if (end.kind === "record") end.landed = true
  else if (has.landed) out.push({ id: "record", of: { kind: "record", rows: [], landed: true } })
  for (const line of out) {
    if (line.of.kind === "record")
      line.of.rows.sort(
        (a, b) => Number(!!a.call.product) - Number(!!b.call.product) || (a.call.at ?? 0) - (b.call.at ?? 0),
      )
    if ((line.of.kind === "record" || line.of.kind === "draft") && line.of.rows.length)
      line.kids = line.of.rows.map(call)
  }
  if (has.untold) out.push({ id: "untold", of: { kind: "untold" } })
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
/** The branches open at first: all but a discarded draft and lookup's steps. */
export const unfolded = (lines: readonly Line[]): string[] =>
  lines.flatMap((l) =>
    !l.kids || (l.of.kind === "draft" && l.of.failed) || (l.of.kind === "call" && l.of.row.phase === "lookup")
      ? []
      : [l.id, ...unfolded(l.kids)],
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

export const partText = (c: unknown): string => {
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
export const requestHits = (r: Row, q: string): number =>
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
  return [reasoning(step), said(step), ...step.calls.flatMap((c) => [shownValue(c.input), shownResult(c)])].reduce(
    (n, text) => n + count(text, q),
    0,
  )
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
): { steps: readonly StageStep[]; status: string; reason?: string; budget?: StageBudget } | undefined => {
  if (!out || typeof out !== "object" || !("status" in out)) return undefined
  const value = out as {
    status: string
    reason?: string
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

/** A tool call's result as its step shows it: the refusal in full, a write's bare acknowledgement as nothing. */
export const shownResult = (c: StageStep["calls"][number]): string => {
  if (!c.result.ok) return `${c.result.code}\n${c.result.message}`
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

/** What a settlement returned; nothing from one that did not finish. */
export interface Recorded {
  changes: readonly DomainChange[]
  products: Readonly<Record<string, unknown>>
  answers: Readonly<Record<string, string>>
}
export const recorded = (r: Row): Recorded | undefined => {
  if (r.phase !== "record" || r.call.product || nativeTrace(r.call.out)?.status !== "completed") return undefined
  const v = (r.call.out as { value?: Partial<Recorded> }).value ?? {}
  return { changes: v.changes ?? [], products: v.products ?? {}, answers: v.answers ?? {} }
}

/** One value a change moved: both sides of a rewrite, `now` alone for a new one, `was` alone for a removed one. */
export interface Delta {
  key: string
  was?: unknown
  now?: unknown
}
export interface Write {
  product: string
  verb: "insert" | "patch" | "remove" | "replace"
  entity?: string // the row a patch is of: its first column's value, else its id
  deltas?: Delta[]
  whole?: { was?: unknown; now: unknown } // a replaced value that is no record, drawn by its shape
}
const isRow = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
/** The keys of `next` over `prev`, a nested record by its own keys. */
const deltas = (prev: Record<string, unknown>, next: Record<string, unknown>, under = ""): Delta[] =>
  Object.entries(next).flatMap(([k, now]) => {
    const was = prev[k]
    if (isRow(was) && isRow(now)) return deltas(was, now, `${under}${k}.`)
    return [{ key: under + k, ...(was !== undefined && !same(was, now) && { was }), now }]
  })
export const writes = (changes: readonly DomainChange[], product: Facts["product"]): Write[] =>
  changes.map((c): Write => {
    switch (c.kind) {
      case "replace": {
        if (!isRow(c.value)) return { product: c.product, verb: "replace", whole: { was: c.prev, now: c.value } }
        const prev = isRow(c.prev) ? c.prev : {}
        const value = c.value
        const gone = Object.keys(prev).filter((k) => !(k in value))
        return {
          product: c.product,
          verb: "replace",
          deltas: [...deltas(prev, value), ...gone.map((key) => ({ key, was: prev[key] }))],
        }
      }
      case "patch_record":
        return { product: c.product, verb: "patch", deltas: deltas(c.prev, c.patch) }
      case "insert_entity":
        return { product: c.collection, verb: "insert", deltas: deltas({}, c.data) }
      case "patch_entity": {
        const shape = product(c.collection)?.shape
        const first = shape?.kind === "table" ? c.prev[shape.columns[0]?.key ?? ""] : undefined
        return {
          product: c.collection,
          verb: "patch",
          entity: first === undefined ? c.entityId : shownValue(first),
          deltas: deltas(c.prev, c.patch),
        }
      }
      case "remove_entity":
        return {
          product: c.collection,
          verb: "remove",
          deltas: Object.entries(c.prev).map(([key, was]) => ({ key, was })),
        }
    }
  })

/** Writes by the product they are of, in the order it was first touched. */
export const byProduct = (ws: readonly Write[]): { id: string; writes: Write[] }[] =>
  [...new Set(ws.map((w) => w.product))].map((id) => ({ id, writes: ws.filter((w) => w.product === id) }))

// ───────── A row's head and its opened result, as data (inspector.tsx draws) ─────────

/** The ordinal after a stage's name, only when that stage ran more than once in the node; a stage's pre-check
 *  (`via: "decision"`) counts apart from its LLM call, and lookup's apart from check's. */
export const ordinals = (rs: readonly Row[]): (number | undefined)[] => {
  const key = (r: Row) =>
    r.call.product ? `${r.phase}:product:${r.call.product}` : r.call.via ? `${r.phase}:${r.call.via}` : r.phase
  return rs.map((r) => {
    const same = rs.filter((x) => key(x) === key(r))
    return same.length > 1 ? same.indexOf(r) + 1 : undefined
  })
}
/** Whether the cache slot exists: any call of the turn read or wrote the cache. */
export const cached = (calls: readonly Call[]): boolean =>
  calls.some((c) => c.usage.cacheRead > 0 || c.usage.cacheWrite > 0)
/** The prose's first sentence: cut after the first 。！？!? (with its closing quotes) or at the first newline. */
export const firstSentence = (text: string): string =>
  /^[^\n]*?(?:[。！？!?][”’"'」』）)]*|(?=\n)|$)/.exec(text.trim())![0].trim()

/** An interface word a pill carries; the drawing turns it into the locale's word. */
export type Word = "precheck" | "escalate" | "stopped" | "exhausted" | "failed" | "sentences"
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
/** What a head reads besides the call: the node's beats and checks, the brief's must, a product as declared. */
export interface Facts {
  beats: readonly { next: string; chance?: number }[]
  checks: readonly { action: string; chance: number; roll: number; hit: boolean }[]
  must: readonly string[]
  product: (id: string) => Asked | undefined
  /** The labels of the fields the chosen readout options write (a readout's answer moves fields, not products). */
  fields: (answers: Readonly<Record<string, string>>) => string[]
}

/** A product's shown name. */
export const labelOf = (f: Pick<Facts, "product">, id: string): string => f.product(id)?.label ?? id
/** The facts as the calls saw them: a product as the last of them that asked for it declared it, else as it is now. */
export const asAsked = (rs: readonly Row[], f: Facts): Facts => ({
  ...f,
  product: (id) => rs.flatMap((r) => r.call.asks ?? []).findLast((p) => p.id === id) ?? f.product(id),
})

/** The entry titles a lookup read (a resident revision is not read again, and carries no title). */
export const readTitles = (calls: readonly StageStep["calls"][number][]): string[] => [
  ...new Set(
    calls.flatMap((c) =>
      c.name === "read_context" && c.result.ok && Array.isArray(c.result.value)
        ? (c.result.value as { title?: unknown }[]).flatMap((x) => (typeof x.title === "string" ? [x.title] : []))
        : [],
    ),
  ),
]
/** The products a record wrote: the world products its changes touched and the scene products it finished with. */
const written = (value: unknown, f: Pick<Facts, "product" | "fields">): string[] => {
  const v = (value ?? {}) as {
    changes?: { product?: string; collection?: string }[]
    products?: Record<string, unknown>
    answers?: Record<string, string>
  }
  return [
    ...new Set([
      ...f.fields(v.answers ?? {}),
      ...(v.changes ?? [])
        .flatMap((c) => [c.product ?? c.collection ?? ""])
        .filter(Boolean)
        .map((id) => labelOf(f, id)),
      ...Object.entries(v.products ?? {}).flatMap(([k, x]) => (x === undefined || x === "" ? [] : [labelOf(f, k)])),
    ]),
  ]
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
    escalate: o.verdict !== "pass",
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
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : [])

/** A row's head: what the stage decided, from the call's answer and the node's facts. `nth`: the row's place among
 *  the node's rows of its stage (decide reads the nth beat). A stage with nothing to say gives no pills. */
export const digest = (r: Row, nth: number, f: Facts): Digest => {
  const out = r.call.out
  const o = (out ?? {}) as Record<string, unknown>
  const native = nativeTrace(out)
  if (native) {
    const bad = abnormal(native.status)
    const value = (out as { value?: unknown }).value
    const calls = native.steps.flatMap((s) => s.calls)
    const names = r.phase === "lookup" ? readTitles(calls) : written(value, f)
    return { pills: [...(bad ? [bad] : []), ...names.map((text) => ({ text }))] }
  }
  // a call that failed has no answer: the row says so, and the page words the fault (inspector.tsx)
  if (r.call.fault && r.call.via !== "decision") return { pills: [{ word: "failed", tone: "bad" }] }
  if (r.call.via === "decision") {
    const x = precheck(out, r.phase)
    return {
      pills: [
        { word: "precheck", ...(x.error !== undefined && { tone: "bad" as const, hint: x.error }) },
        ...(x.escalate ? [{ word: "escalate" as const }] : []),
        ...x.delivered.map((text) => ({ text })),
      ],
    }
  }
  switch (r.phase) {
    case "decide": {
      const beat = f.beats[nth]
      if (beat?.chance === undefined) return { pills: [{ text: beat?.next ?? "end" }] }
      const c = f.checks[f.beats.slice(0, nth + 1).filter((b) => b.chance !== undefined).length - 1]
      return c
        ? {
            pills: [{ text: c.action, tone: c.hit ? "ok" : "bad" }],
            note: `${c.roll.toFixed(2)} / ${Math.round(c.chance * 100)}%`,
          }
        : { pills: [{ text: beat.next }] }
    }
    case "direct":
      return {
        pills: [
          ...ids(o.must).map((text) => ({ text })),
          ...ids(o.may).map((text) => ({ text, tone: "soft" as const })),
        ],
      }
    case "narrate": {
      return {
        pills: r.status === "stopped" ? [{ word: "stopped", tone: "warn" }] : [],
        line: firstSentence(typeof out === "string" ? out : ""),
      }
    }
    case "record": {
      const value = r.call.product && o[r.call.product]
      if (typeof value === "string" && value.trim()) return { pills: [], line: firstSentence(value) }
      return { pills: Array.isArray(value) && value.length ? [{ text: String(value.length) }] : [] }
    }
    case "check": {
      const fired = ids(o.fired)
      return {
        pills: [
          ...f.must.filter((id) => !fired.includes(id)).map((text) => ({ text, tone: "bad" as const })),
          ...ids(o.violated).map((text) => ({ text, tone: "bad" as const })),
        ],
      }
    }
    case "polish":
      return { pills: [{ word: "sentences", n: polishPairs(r.call).filter((x) => x.before !== x.after).length }] }
    default:
      return { pills: [] }
  }
}

/** One item of a tool step's line: a search and its hit count, the titles read, a record operation on a product by
 *  its shown name, or the completion call as what it wrote. A step that did nothing has no items, and no line. */
export type Op =
  | { kind: "search"; query: string; n?: number; error?: string }
  | { kind: "read"; titles: string[]; error?: string }
  | { kind: "op"; verb: string; target: string; error?: string }
  | { kind: "wrote"; names: string[]; error?: string }
export const stepOps = (step: StageStep, f: Pick<Facts, "product" | "fields">): Op[] =>
  step.calls.flatMap((c): Op[] => {
    const error = c.result.ok ? undefined : c.result.code
    const e = error === undefined ? {} : { error }
    if (c.name === "search_context") {
      const q = (c.input as { query?: unknown } | undefined)?.query
      return [
        {
          kind: "search",
          query: typeof q === "string" ? q : "",
          ...(c.result.ok && Array.isArray(c.result.value) && { n: c.result.value.length }),
          ...e,
        },
      ]
    }
    if (c.name === "read_context") return [{ kind: "read", titles: readTitles([c]), ...e }]
    if (c.name === "finish_record") {
      const names = c.result.ok ? written(c.result.value, f) : []
      return names.length || error !== undefined ? [{ kind: "wrote", names, ...e }] : []
    }
    const m = /^(read|replace|patch|insert|remove)_(.+)$/.exec(c.name)
    return [
      m ? { kind: "op", verb: m[1], target: labelOf(f, m[2]), ...e } : { kind: "op", verb: c.name, target: "", ...e },
    ]
  })
