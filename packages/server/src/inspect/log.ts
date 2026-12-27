// A turn log (logbook/file.ts `TurnRecord`): one line a finished action, in the order they ended. It has no tree and no
// texts by hash; its own weight is the failed attempts, each with the request as it was sent. A line cut short (the
// process died, or the file was) is counted and passed over.
import type { TurnRecord, TurnRecordAttempt, TurnRecordCall } from "../logbook/file.ts"
import { clipOf } from "./detail.ts"
import { troubleOf, usageLine, type Trouble } from "./facts.ts"
import { block, factLines, flat, heading, more, seconds, size, troubleBlock, troubleLine } from "./print.ts"
import { at, bytesOf, cut, isObj, json, num, objs, Refusal, str, type Obj } from "./raw.ts"
import { answer, limitOf, type Request } from "./request.ts"
import { matching, troubleField, wordsOf, type Field } from "./search.ts"
import type { About, Opened } from "./source.ts"

interface Line {
  readonly line: number
  readonly bytes: number
  readonly json: Obj
}
export interface TurnLog {
  readonly lines: Line[]
  readonly broken: number
}

const isRecord = (v: unknown): v is Obj =>
  isObj(v) && at<TurnRecord>(v, "story") !== undefined && at<TurnRecord>(v, "end") !== undefined

/** None when no line is a turn's record. */
export const readLog = (text: string, bytes: number): Opened | undefined => {
  const lines: Line[] = []
  let broken = 0
  let n = 0
  for (const line of text.split("\n")) {
    n++
    if (!line.trim()) continue
    try {
      const value: unknown = JSON.parse(line)
      if (isRecord(value)) lines.push({ line: n, bytes: bytesOf(line), json: value })
      else broken++
    } catch {
      broken++
    }
  }
  if (!lines.length) return undefined
  const notes = broken ? [`${broken} lines are no turn's record (cut short, or something else) and are left out`] : []
  return { about: { format: "turns", version: null, bytes, facts: {}, notes }, log: { lines, broken } }
}

interface Attempt {
  phase: string
  model: string
  attempt: number
  status: number | null
  ms: number | null
  url: string
  requestId: string | null
  error: string
}
interface Entry {
  line: number
  at: string
  kind: string
  conversation: number | null
  node: number | null
  action: string
  end: string
  phase: string | null
  ms: number
  bytes: number
  usage: unknown
  calls: { phase: string; model: string | null; ms: number | null; usage: unknown; failed: boolean }[]
  troubles: Trouble[]
  attempts: Attempt[]
}

const attemptOf = (a: Obj): Attempt => ({
  phase: str(at<TurnRecordAttempt>(a, "phase")) ?? "?",
  model: str(at<TurnRecordAttempt>(a, "model")) ?? "?",
  attempt: num(at<TurnRecordAttempt>(a, "attempt")) ?? 0,
  status: num(at<TurnRecordAttempt>(a, "status")) ?? null,
  ms: num(at<TurnRecordAttempt>(a, "ms")) ?? null,
  url: str(at<TurnRecordAttempt>(a, "url")) ?? "",
  requestId: str(at<TurnRecordAttempt>(a, "requestId")) ?? null,
  error: str(at<TurnRecordAttempt>(a, "error")) ?? "",
})
const attemptsOf = (o: Obj): Obj[] => objs(at<TurnRecord>(o, "failedAttempts"))

/** A fault that only points at its attempt takes that attempt's error for its message. */
const troubleAt = (where: string, fault: Obj, attempts: readonly Attempt[]): Trouble => {
  const t = troubleOf(where, fault)
  const n = num(fault["attempt"])
  const own = n === undefined ? undefined : attempts.find((a) => a.attempt === n)
  return own && !t.message ? { where: t.where, code: t.code, message: own.error, detail: t.detail } : t
}

const entryOf = ({ line, bytes, json: o }: Line): Entry => {
  const attempts = attemptsOf(o).map(attemptOf)
  const calls = objs(at<TurnRecord>(o, "calls"))
  const action = str(at<TurnRecord>(o, "action")) ?? "?"
  const phase = str(at<TurnRecord>(o, "phase")) ?? null
  const troubles: Trouble[] = []
  const fault = at<TurnRecord>(o, "fault")
  if (isObj(fault)) troubles.push(troubleAt(phase ?? "turn", fault, attempts))
  else
    for (const c of calls) {
      const own = at<TurnRecordCall>(c, "fault")
      if (isObj(own)) troubles.push(troubleAt(`call ${str(at<TurnRecordCall>(c, "phase")) ?? "?"}`, own, attempts))
    }
  return {
    line,
    at: str(at<TurnRecord>(o, "at")) ?? "",
    kind: action === "chat" ? "chat" : "story",
    conversation: num(at<TurnRecord>(o, "story")) ?? null,
    node: num(at<TurnRecord>(o, "node")) ?? null,
    action,
    end: str(at<TurnRecord>(o, "end")) ?? "?",
    phase,
    ms: num(at<TurnRecord>(o, "ms")) ?? 0,
    bytes,
    usage: at<TurnRecord>(o, "usage") ?? null,
    calls: calls.map((c) => ({
      phase: str(at<TurnRecordCall>(c, "phase")) ?? "?",
      model: str(at<TurnRecordCall>(c, "model")) ?? null,
      ms: num(at<TurnRecordCall>(c, "ms")) ?? null,
      usage: at<TurnRecordCall>(c, "usage") ?? null,
      failed: at<TurnRecordCall>(c, "fault") !== undefined,
    })),
    troubles,
    attempts,
  }
}

const nameOf = (e: Entry): string => `${e.kind} ${e.conversation ?? "?"}${e.node === null ? "" : ` #${e.node}`}`
const entryLine = (e: Entry): string =>
  `${String(e.line).padStart(5)}  ${flat(e.at)}  ${nameOf(e)} · ${flat(e.action)} · ${flat(e.end)} · ${seconds(e.ms)}${e.troubles.map((t) => `  ${troubleLine(t, 120)}`).join("")}${!e.troubles.length && e.attempts.length ? `  ${e.attempts.length} failed attempts, then recovered` : ""}`

/** Whether anything failed on the way, recovered from or not. */
const isIll = (e: Entry): boolean => e.end === "failed" || e.troubles.length > 0 || e.attempts.length > 0

const summary = (r: Request, about: About, entries: Entry[], broken: number): string => {
  const ends: Record<string, number> = {}
  const usage: Record<string, number> = {}
  const conversations = new Map<string, { kind: string; id: number | null; records: number; failed: number }>()
  let attempts = 0
  for (const e of entries) {
    ends[e.end] = (ends[e.end] ?? 0) + 1
    attempts += e.attempts.length
    if (isObj(e.usage))
      for (const key of Object.keys(e.usage)) usage[key] = (usage[key] ?? 0) + (num(e.usage[key]) ?? 0)
    const key = `${e.kind} ${e.conversation ?? "?"}`
    const c = conversations.get(key) ?? { kind: e.kind, id: e.conversation, records: 0, failed: 0 }
    c.records++
    if (e.end === "failed") c.failed++
    conversations.set(key, c)
  }
  const limit = limitOf(r)
  const bySize = [...entries].sort((a, b) => b.bytes - a.bytes)
  const largest = (limit ? bySize.slice(0, limit) : bySize).map((e) => ({ line: e.line, bytes: e.bytes, end: e.end }))
  const listed = [...conversations.values()]
  const result = {
    bytes: about.bytes,
    notes: about.notes,
    records: entries.length,
    broken,
    from: entries.length ? entries[0].at : "",
    to: entries.length ? entries[entries.length - 1].at : "",
    ends,
    failedAttempts: attempts,
    usage,
    conversations: listed,
    largestRecords: largest,
  }
  return answer(r, about, result, () => {
    const shown = limit ? listed.slice(0, limit) : listed
    return [
      heading(about),
      ...about.notes.map((n) => `! ${n}`),
      `${entries.length} records, ${result.from} to ${result.to}`,
      ...factLines({ ends, usage, failedAttempts: attempts }),
      "",
      ...shown.map((c) => `${c.kind} ${c.id ?? "?"}  ${c.records} records${c.failed ? `, ${c.failed} failed` : ""}`),
      ...more(shown.length, listed.length, "conversations"),
      "",
      "largest records",
      ...largest.map((e) => `  ${size(e.bytes).padStart(9)}  line ${e.line}  ${flat(e.end)}`),
    ]
  })
}

const detail = (r: Request, about: About, log: TurnLog, entries: Entry[], total: number): string => {
  const clip = clipOf(r.full)
  const raw = new Map(log.lines.map((l) => [l.line, l.json]))
  const sent = (e: Entry) =>
    attemptsOf(raw.get(e.line) ?? {}).map((a) => ({
      ...attemptOf(a),
      request: clip(str(at<TurnRecordAttempt>(a, "requestBody")) ?? ""),
      body: clip(str(at<TurnRecordAttempt>(a, "body")) ?? ""),
    }))
  const records = entries.map((e) => ({ ...e, attempts: sent(e) }))
  return answer(r, about, { total, shown: records.length, records }, () => {
    const lines = [`${total} records · ${heading(about)}`]
    for (const e of records) {
      lines.push("", entryLine({ ...e, troubles: [], attempts: [] }))
      for (const t of e.troubles) lines.push(...troubleBlock(t, "  ", clip))
      for (const c of e.calls) {
        const usage = usageLine(c.usage)
        const facts = [flat(c.phase), ...(c.model ? [flat(c.model)] : []), ...(c.ms === null ? [] : [seconds(c.ms)])]
        lines.push(`  ${c.failed ? "✗" : "✓"} ${[...facts, ...(usage ? [usage] : [])].join(" · ")}`)
      }
      for (const a of e.attempts) {
        const status = a.status === null ? "no response" : `HTTP ${a.status}`
        lines.push(`  attempt ${a.attempt} ${flat(a.phase)} · ${flat(a.model)} · ${status} · ${flat(a.url)}`)
        lines.push(...block(clip(a.error), "    "))
        if (a.body.text) lines.push("    written before it broke", ...block(a.body, "      "))
        if (a.request.text) lines.push("    request", ...block(a.request, "      "))
      }
    }
    return [...lines, ...more(records.length, total, "records")]
  })
}

const search = (r: Request, about: About, log: TurnLog, entries: Entry[]): string => {
  const words = wordsOf(r.words)
  const raw = new Map(log.lines.map((l) => [l.line, l.json]))
  const all: { entry: Entry; matches: { field: string; snippet: string }[] }[] = []
  for (const entry of entries) {
    const fields: Field[] = [{ field: "record", text: json(at<TurnRecord>(raw.get(entry.line) ?? {}, "calls")) }]
    for (const t of entry.troubles) fields.push(troubleField(t))
    for (const a of attemptsOf(raw.get(entry.line) ?? {})) {
      const n = num(at<TurnRecordAttempt>(a, "attempt")) ?? 0
      fields.push(
        { field: `attempt ${n} error`, text: str(at<TurnRecordAttempt>(a, "error")) ?? "" },
        { field: `attempt ${n} request`, text: str(at<TurnRecordAttempt>(a, "requestBody")) ?? "" },
        { field: `attempt ${n} body`, text: str(at<TurnRecordAttempt>(a, "body")) ?? "" },
      )
    }
    const matches = matching(fields, words)
    if (matches.length) all.push({ entry, matches })
  }
  const limit = limitOf(r)
  const shown = limit ? all.slice(0, limit) : all
  const hits = shown.map(({ entry: e, matches }) => ({
    line: e.line,
    at: e.at,
    kind: e.kind,
    conversation: e.conversation,
    node: e.node,
    end: e.end,
    matches,
  }))
  return answer(r, about, { words, total: all.length, shown: hits.length, hits }, () => [
    `${all.length} records hold ${words.map((w) => `"${flat(w)}"`).join(" and ")} · ${heading(about)}`,
    ...shown.flatMap(({ entry, matches }) => [
      entryLine({ ...entry, troubles: [], attempts: [] }),
      ...matches.map((m) => `         ${flat(m.field)}: ${flat(m.snippet)}`),
    ]),
    ...more(shown.length, all.length, "records"),
  ])
}

const list = (r: Request, about: About, all: Entry[]): string => {
  const entries = r.failed ? all.filter(isIll) : all
  const nodes = entries.map((e) => ({
    line: e.line,
    at: e.at,
    kind: e.kind,
    conversation: e.conversation,
    node: e.node,
    action: e.action,
    end: e.end,
    ms: e.ms,
    failedAttempts: e.attempts.length,
    troubles: e.troubles.map((t) => ({ where: t.where, code: t.code, message: cut(t.message, 120).text })),
  }))
  return answer(r, about, { total: all.length, shown: nodes.length, records: nodes }, () => [
    `${entries.length} records · ${heading(about)}`,
    ...entries.map(entryLine),
  ])
}

export const logAnswer = (r: Request, about: About, log: TurnLog): string => {
  const id = r.story ?? r.chat
  const kind = r.story === null ? "chat" : "story"
  const entries = log.lines.map(entryOf).filter((e) => id === null || (e.kind === kind && e.conversation === id))
  if (!entries.length) throw new Refusal("not-in-file", `no record of ${kind} ${id ?? "?"} in this log`)
  if (r.command === "summary") return summary(r, about, entries, log.broken)
  if (r.command === "search") return search(r, about, log, entries)
  if (r.command === "tree") {
    if (r.head) throw new Refusal("inspect-usage", "a turn log is a list in time: it has no head line")
    return list(r, about, entries)
  }
  if (r.command === "turn") {
    const node = Number(r.words[0].replace("#", ""))
    const own = entries.filter((e) => e.node === node)
    if (!own.length) throw new Refusal("not-in-file", `no record of node #${node} in this log`)
    const whose = [...new Set(own.map((e) => `${e.kind} ${e.conversation ?? "?"}`))]
    if (whose.length > 1)
      throw new Refusal("inspect-usage", `#${node} is in ${whose.join(", ")}: add --story <id> or --chat <id>`)
    return detail(r, about, log, own, own.length)
  }
  if (r.command === "failed") {
    const ill = entries.filter(isIll).reverse()
    const limit = limitOf(r)
    return detail(r, about, log, limit ? ill.slice(0, limit) : ill, ill.length)
  }
  if (r.command === "blob") throw new Refusal("not-in-file", "a turn log keeps no texts by hash")
  return answer(r, about, { total: 0, bytes: 0, shown: 0, blobs: [] as string[] }, () => [
    `a turn log keeps no texts by hash · ${heading(about)}`,
  ])
}
