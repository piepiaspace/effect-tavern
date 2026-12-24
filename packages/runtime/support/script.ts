// The scripted narrator's reader: a fake call's stage document (src/request.ts writes it) read back into the fields the
// scripted models answer from, and a well-formed answer per stage. loop.ts, the dev server's MODEL=fake and the server
// tests answer through it, each overriding only what its scenario needs; test/request.test.ts asserts it against the writer.
import { fakeText, ModelError, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { DREAM } from "../src/context-engine/prompts.ts"
import type { Phase } from "../src/session.ts"

export interface StageDoc {
  phase: Phase
  subject: string // the unwrapped <input> / <draft> / <scene> text, or the last message's text on narrate
  input: string // what the player asked for, beside record's scene; "" on every other stage
  asked: string[] // record's product asks
  schemas?: Readonly<Record<string, unknown>> // per-product JSON schemas on record / theater calls
  tools: string[]
  targets: [id: string, sentence: string][] // polish's <target> marks
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const unwrap = (s: string) =>
  /^<(?:input|draft|scene)>\n([\s\S]*?)\n<\/(?:input|draft|scene)>(?:\n|$)/.exec(s)?.[1] ?? s

const firstEnumLiteral = (s: unknown): string | undefined => {
  if (!isRecord(s)) return undefined
  if (typeof s.const === "string") return s.const
  if (Array.isArray(s.enum)) return s.enum.find((x): x is string => typeof x === "string")
  const branches = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : undefined
  if (branches && branches.length > 0 && branches.every((b) => firstEnumLiteral(b) !== undefined))
    return firstEnumLiteral(branches[0])
  return undefined
}

const columnFallback = (s: unknown): unknown => {
  const lit = firstEnumLiteral(s)
  if (lit !== undefined) return lit
  if (!isRecord(s)) return undefined
  if (s.type === "integer" || s.type === "number") return typeof s.minimum === "number" && s.minimum > 1 ? s.minimum : 1
  if (s.type === "string") return ""
  if (s.type === "boolean") return false
  const branches = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : undefined
  if (branches) {
    for (const b of branches) {
      const v = columnFallback(b)
      if (v !== undefined) return v
    }
  }
  return undefined
}

const enumTableFallback = (s: unknown): unknown[] | undefined => {
  if (!isRecord(s) || s.type !== "array" || !isRecord(s.items)) return undefined
  if (s.items.type !== "object" || !isRecord(s.items.properties)) return undefined
  const cols = Object.entries(s.items.properties)
  if (!cols.some(([, col]) => firstEnumLiteral(col) !== undefined)) return undefined
  if (s.maxItems === 0) return []
  return [Object.fromEntries(cols.map(([k, col]) => [k, columnFallback(col)]))]
}

export const readStage = (o: FakeCall): StageDoc => {
  const msgs = o.prompt.map(fakeText)
  const last = msgs.at(-1) ?? ""
  const [, input = "", task = ""] = /\n<\/scene>\n\n(?:<input>\n([\s\S]*?)\n<\/input>\n\n)?([\s\S]*)$/.exec(last) ?? []
  const recordTask = task.split("\n")
  const fnTools = o.tools?.filter((t) => t.type === "function") ?? []
  const tools = fnTools.map((t) => t.name)
  const rootSchema =
    o.responseFormat?.type === "json" ? o.responseFormat.schema : fnTools.find((t) => t.name === "commit")?.inputSchema
  const schemas = isRecord(rootSchema) && isRecord(rootSchema.properties) ? rootSchema.properties : undefined
  const hasCommit = tools.includes("commit")
  const agentPhase: Phase = tools.includes("polish_scan")
    ? "polish"
    : last.startsWith("<scene>")
      ? "record"
      : msgs.some((m) => /Available \(|entries available, too many/.test(m))
        ? "lookup"
        : "direct"
  return {
    tools,
    subject: unwrap(last),
    input,
    phase: (hasCommit
      ? agentPhase
      : last.includes(DREAM)
        ? "direct"
        : (o.responseFormat?.type === "json" && o.responseFormat.name) || "narrate") as Phase,
    asked: recordTask.flatMap((l) => /^(\w+): /.exec(l)?.[1] ?? []),
    ...(schemas && { schemas }),
    targets: [...last.matchAll(/<target id="(hit-\d+)"[^>]*>(.*?)<\/target>/g)].map(
      ([, id, s]) => [id, s] as [string, string],
    ),
  }
}

/** A stage's structured answer in the form its call takes: `commit` in an agent's loop, JSON text otherwise. */
export const submit = (doc: Pick<StageDoc, "tools">, input: unknown): FakeReply =>
  doc.tools.includes("commit") ? { text: "", toolCalls: [{ name: "commit", input }] } : { text: JSON.stringify(input) }

/** A well-formed answer for the stage, in `fake()`'s reply shape: lookup reads nothing, direct leaves the notebook
 *  empty, polish echoes every target, record fills each asked theater from `canned`, and synthesizes one row for any uncanned enum-table schema, narrate says hello. */
export const defaultAnswer = (doc: StageDoc, canned: Record<string, unknown> = {}): FakeReply => {
  const answer = (input: unknown) => submit(doc, input)
  switch (doc.phase) {
    case "lookup":
      return answer({ deliver: [] })
    case "direct":
      return answer({})
    case "polish":
      return answer(Object.fromEntries(doc.targets))
    case "record": {
      const ids = [...new Set([...doc.asked, ...Object.keys(doc.schemas ?? {})])]
      return answer(
        Object.fromEntries(
          ids.map((id) => [id, Object.hasOwn(canned, id) ? canned[id] : enumTableFallback(doc.schemas?.[id])]),
        ),
      )
    }
    case "narrate":
      return doc.tools.includes("deliver")
        ? { text: "", toolCalls: [{ name: "deliver", input: { text: "hello world" } }] }
        : { text: "hello world" }
  }
}

/** Scripted retrieval, used by integration fixtures. */
export const lookupAnswer = (o: FakeCall, query?: string): FakeReply => {
  const doc = readStage(o)
  const answer = (deliver: string[]) => submit(doc, { deliver })
  if (!query) return answer([])
  const needle = query.toLowerCase()
  const lines = o.prompt.map(fakeText).join("\n").split("\n")
  const deliver: string[] = []
  for (const line of lines) {
    const m = /^\s*((?:card|pack):\S+)(?: \| (.*))?$/.exec(line)
    if (m && (m[1].toLowerCase().includes(needle) || m[2]?.toLowerCase().includes(needle))) deliver.push(m[1])
  }
  return answer(deliver)
}

/** Upstream HTTP 400 safety block error matching Google Decisions API refusal shape. */
export const safetyBlocked = () =>
  new ModelError({
    message: "Bad Request",
    cause: new Error("safety"),
    fault: {
      code: "upstream",
      status: 400,
      message: "Bad Request",
      body: JSON.stringify({ error: { code: "safety" } }),
    },
  })
