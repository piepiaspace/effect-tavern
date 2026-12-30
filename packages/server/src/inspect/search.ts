// `search`: the nodes that hold every word asked for, somewhere in what they say, call, fail with or name by hash. A word
// is as the shell gave it, so a quoted phrase is one; case is folded in ASCII alone, as the library's own search does,
// which keeps every offset true in any script.
import type { TextAttachment, TurnInput } from "@effect-tavern/runtime/src/prompt-input.ts"
import type { ChatToolCallFact } from "@effect-tavern/runtime/src/chat.ts"
import type { NoteMeta } from "@effect-tavern/runtime/src/context-engine/notes.ts"
import type { Polished, Turn } from "@effect-tavern/runtime/src/journal.ts"
import { callTroubles } from "./detail.ts"
import {
  inlineOutput,
  inputOf,
  mediaOf,
  notesOf,
  outputHash,
  piecesOf,
  systemPromptHash,
  type NodeFacts,
  type Trouble,
} from "./facts.ts"
import { flat, heading, more, named } from "./print.ts"
import { at, isObj, json, objs, str, textOf, type Obj } from "./raw.ts"
import { answer, chosen, limitOf, type Asked } from "./request.ts"
import type { Conversation, TreeSource } from "./source.ts"
import { placeOf, placeText, scan } from "./tree.ts"

export interface Field {
  readonly field: string
  readonly text: string
}
export interface Match {
  field: string
  snippet: string
}

const fold = (s: string): string => s.replace(/[A-Z]+/g, (m) => m.toLowerCase())
export const wordsOf = (words: readonly string[]): string[] => [...new Set(words.map(fold))].filter((w) => w !== "")

const BEFORE = 40
const AFTER = 80
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff
/** The word where it stands, with its surroundings on one line; neither end splits a character. */
const snippet = (text: string, start: number, length: number): string => {
  let from = Math.max(0, start - BEFORE)
  let to = Math.min(text.length, start + length + AFTER)
  if (from > 0 && isLow(text.charCodeAt(from))) from--
  if (to < text.length && isLow(text.charCodeAt(to))) to++
  const line = text.slice(from, to).replace(/\s+/g, " ").trim()
  return `${from ? "…" : ""}${line}${to < text.length ? "…" : ""}`
}

/** One snippet a field for each word it holds, or none when a word is in no field. */
export const matching = (fields: readonly Field[], words: readonly string[]): Match[] => {
  const out: Match[] = []
  const missing = new Set(words)
  const cased = words.some((w) => /[a-z]/.test(w)) // else there is nothing to fold: most of a search's time, in Chinese
  for (const f of fields) {
    if (!f.text) continue
    const folded = cased ? fold(f.text) : f.text
    let shown = -1 // the end of the last snippet, so words standing together share one
    for (const word of words) {
      const start = folded.indexOf(word)
      if (start < 0) continue
      missing.delete(word)
      if (shown >= 0 && Math.abs(start - shown) < AFTER) continue
      shown = start
      out.push({ field: f.field, snippet: snippet(f.text, start, word.length) })
    }
  }
  return missing.size ? [] : out
}

export const troubleField = (t: Trouble): Field => ({
  field: `failure of ${t.where}`,
  text: [t.code ?? "", t.message, json(t.detail)].join("\n"),
})

/** What a node says, field by field. A system prompt stands on every turn of its chat, so it answers at the first. */
const fieldsOf = (source: TreeSource, node: Obj, facts: NodeFacts, prompts: Set<string>): Field[] => {
  const input = inputOf(node)
  const out: Field[] = [
    { field: "input", text: str(at<TurnInput>(input, "text")) ?? "" },
    { field: "note", text: str(at<TurnInput>(input, "note")) ?? "" },
  ]
  for (const a of objs(at<TurnInput>(input, "attachments"))) {
    const hash = str(at<TextAttachment>(a, "hash"))
    const name = str(at<TextAttachment>(a, "name")) ?? "attachment"
    const text = str(at<TextAttachment>(a, "text")) ?? (hash ? source.body(hash) : undefined)
    out.push({ field: `attachment ${name}`, text: `${name}\n${text ?? str(at<TextAttachment>(a, "preview")) ?? ""}` })
  }
  for (const p of piecesOf(node)) {
    if (!p.tool) {
      out.push({ field: p.kind, text: p.text })
      continue
    }
    const hash = outputHash(p.tool.fact)
    out.push(
      { field: `tool ${p.tool.name} input`, text: `${p.tool.name} ${textOf(p.tool.input)}` },
      {
        field: `tool ${p.tool.name} output`,
        text: (hash ? source.body(hash) : undefined) ?? inlineOutput(p.tool.fact),
      },
      { field: `tool ${p.tool.name} error`, text: textOf(at<ChatToolCallFact>(p.tool.fact, "error")) },
    )
  }
  const polished = at<Turn>(node, "polished")
  if (isObj(polished)) out.push({ field: "polished", text: str(at<Polished>(polished, "text")) ?? "" })
  const theaters = at<Turn>(node, "theaters")
  if (isObj(theaters))
    for (const key of Object.keys(theaters)) out.push({ field: `theater ${key}`, text: textOf(theaters[key]) })
  for (const { note } of notesOf(node))
    if (note) {
      const key = str(at<NoteMeta>(note, "key")) ?? "?"
      const body = source.body(str(at<NoteMeta>(note, "bodyHash")) ?? "") ?? ""
      out.push({ field: `kept note ${key}`, text: `${key}\n${str(at<NoteMeta>(note, "summary")) ?? ""}\n${body}` })
    }
  for (const m of mediaOf(node))
    out.push({ field: `${m.kind} of ${m.from}`, text: [m.label ?? "", m.item ?? "", m.mime, m.hash].join("\n") })
  const prompt = systemPromptHash(node)
  if (prompt && !prompts.has(prompt)) {
    prompts.add(prompt)
    out.push({ field: "system prompt", text: source.body(prompt) ?? "" })
  }
  for (const t of facts.troubles) out.push(troubleField(t))
  return out
}

interface Hit {
  kind: string
  conversation: number | null
  title: string | null
  node: number
  turn: number
  onHead: boolean
  leaves: number | null
  status: string
  matches: Match[]
}

export const search = ({ request, about, source }: Asked): string => {
  const words = wordsOf(request.words)
  const limit = limitOf(request)
  const hits: { conversation: Conversation; hit: Hit }[] = []
  let total = 0
  for (const c of chosen(source, request)) {
    const failures = new Map<number, Field[]>()
    for (const { node, row } of source.failedCalls(c))
      if (row.call) failures.set(node, [...(failures.get(node) ?? []), ...callTroubles(row.call).map(troubleField)])
    const prompts = new Set<string>()
    const found: { id: number; status: string; matches: Match[] }[] = []
    const tree = scan(source, c, (node, facts) => {
      const fields = [...fieldsOf(source, node.json, facts, prompts), ...(failures.get(node.id) ?? [])]
      const matches = matching(fields, words)
      if (!matches.length) return
      total++
      if (!limit || hits.length + found.length < limit) found.push({ id: node.id, status: facts.status, matches })
    })
    for (const f of found) {
      const p = placeOf(tree, f.id)
      hits.push({
        conversation: c,
        hit: {
          kind: c.kind,
          conversation: c.id,
          title: c.title,
          node: f.id,
          turn: p.turn,
          onHead: p.onHead,
          leaves: p.leaves,
          status: f.status,
          matches: f.matches,
        },
      })
    }
  }
  const result = { words, total, shown: hits.length, hits: hits.map((h) => h.hit) }
  return answer(request, about, result, () => {
    const lines = [`${total} nodes hold ${words.map((w) => `"${flat(w)}"`).join(" and ")} · ${heading(about)}`]
    let last: Conversation | undefined
    for (const { conversation, hit } of hits) {
      if (conversation !== last) lines.push("", named(conversation))
      last = conversation
      lines.push(`  #${hit.node} · ${placeText(hit)} · ${hit.status}`)
      for (const m of hit.matches) lines.push(`    ${flat(m.field)}: ${flat(m.snippet)}`)
    }
    return [...lines, ...more(hits.length, total, "nodes")]
  })
}
