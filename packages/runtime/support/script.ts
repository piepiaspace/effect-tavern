// The scripted narrator's reader: a fake call's stage document (src/request.ts writes it) read back into the fields the
// scripted models answer from, and a well-formed answer per stage. loop.ts, the dev server's MODEL=fake and the server
// tests answer through it, each overriding only what its scenario needs; test/request.test.ts asserts it against the writer.
import { fakeText, ModelError, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { DREAM } from "../src/context-engine/prompts.ts"
import type { Phase } from "../src/session.ts"

export interface StageDoc {
  phase: Phase
  subject: string // the unwrapped <input> / <draft> / <scene> text, or the last message's text on narrate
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
  const recordTask = last.split("\n</scene>\n\n")[1]?.split("\n") ?? []
  const fnTools = o.tools?.filter((t) => t.type === "function") ?? []
  const tools = fnTools.map((t) => t.name)
  const rootSchema = o.responseFormat?.type === "json" ? o.responseFormat.schema : undefined
  const schemas = isRecord(rootSchema) && isRecord(rootSchema.properties) ? rootSchema.properties : undefined
  const hasRunCode = tools.includes("run_code")
  const runCodePhase: Phase = last.startsWith("<scene>")
    ? "record"
    : msgs.some((m) => m.includes("Available ("))
      ? "lookup"
      : "direct"
  return {
    tools,
    subject: unwrap(last),
    phase: (hasRunCode
      ? runCodePhase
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

/** A well-formed answer for the stage, in `fake()`'s reply shape: lookup reads nothing, direct leaves the notebook
 *  empty, polish echoes every target, record fills each asked theater from `canned`, and synthesizes one row for any uncanned enum-table schema, narrate says hello. */
export const defaultAnswer = (doc: StageDoc, canned: Record<string, unknown> = {}): FakeReply => {
  const json = (v: unknown) => ({ text: JSON.stringify(v) })
  const commitCode = (value: unknown): FakeReply => ({
    text: "",
    toolCalls: [{ name: "run_code", input: { code: `return { kind: "commit", value: ${JSON.stringify(value)} }` } }],
  })
  switch (doc.phase) {
    case "lookup":
      return doc.tools.includes("run_code") ? commitCode({ deliver: [] }) : json({ deliver: [] })
    case "direct":
      return doc.tools.includes("run_code") ? commitCode({}) : { text: "{}" }
    case "polish":
      return json(Object.fromEntries(doc.targets))
    case "record": {
      if (doc.tools.includes("run_code")) {
        const events = canned.events !== undefined ? `, events: ${JSON.stringify(canned.events)}` : ""
        if (canned.state !== undefined) {
          const code = [
            "const merge = (a, b) => {",
            "  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return b;",
            "  const out = { ...a };",
            "  for (const [k, v] of Object.entries(b)) out[k] = merge(out[k], v);",
            "  return out;",
            "};",
            `const next = merge(structuredClone(host.state.get()), ${JSON.stringify(canned.state)});`,
            `return { kind: "commit", value: { state: next${events} } };`,
          ].join("\n")
          return { text: "", toolCalls: [{ name: "run_code", input: { code } }] }
        }
        return commitCode({
          ...(canned.events !== undefined && { events: canned.events }),
        })
      }
      const ids = [...new Set([...doc.asked, ...Object.keys(doc.schemas ?? {})])]
      return json(
        Object.fromEntries(
          ids.map((id) => [id, Object.hasOwn(canned, id) ? canned[id] : enumTableFallback(doc.schemas?.[id])]),
        ),
      )
    }
    case "narrate":
      return { text: "hello world" }
  }
}

/** Scripted retrieval, used by integration fixtures. */
export const lookupAnswer = (o: FakeCall, query?: string): FakeReply => {
  const fnTools = o.tools?.filter((t) => t.type === "function") ?? []
  if (fnTools.some((t) => t.name === "run_code")) {
    const code = query
      ? `const hits = await host.lore.search(${JSON.stringify(query)}); return { kind: "commit", value: { deliver: hits.map(h => h.resourceId) } }`
      : 'return { kind: "commit", value: { deliver: [] } }'
    return { text: "", toolCalls: [{ name: "run_code", input: { code } }] }
  }
  if (!query) return { text: '{"deliver":[]}' }
  const needle = query.toLowerCase()
  const lines = o.prompt.map(fakeText).join("\n").split("\n")
  const deliver: string[] = []
  for (const line of lines) {
    const m = /^\s*((?:card|pack):[^\s]+)\s+(.*)$/.exec(line)
    if (m && (m[1].toLowerCase().includes(needle) || m[2].toLowerCase().includes(needle))) deliver.push(m[1])
  }
  return { text: JSON.stringify({ deliver }) }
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
