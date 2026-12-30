// What a node of either tree says, a story's `Turn` or a free chat's `ChatTurn`, of this version or an older one. Which
// of the two it is shows in its own fields: a chat's node keeps `steps`. A story node from before a turn's facts were
// kept by source (library v32, backup v6) says how it ended in `end`, and one before v46 holds its attachments' texts.
import type {
  ChatStepFact,
  ChatStepPart,
  ChatToolCallFact,
  ChatTurn,
  ToolOutputPayload,
} from "@effect-tavern/runtime/src/chat.ts"
import type { GeneratedMedia, MediaAsset } from "@effect-tavern/runtime/src/generated-media.ts"
import type { NoteDeltaOp, NoteMeta, NoteRecallSnapshot } from "@effect-tavern/runtime/src/context-engine/notes.ts"
import type { Polished, Turn } from "@effect-tavern/runtime/src/journal.ts"
import type { TextAttachment, TurnInput } from "@effect-tavern/runtime/src/prompt-input.ts"
import type { StageRecord } from "@effect-tavern/runtime/src/stage-state.ts"
import type { Fault } from "@effect-tavern/provider/src/fault.ts"
import { at, isObj, json, num, objs, str, textOf, type Obj } from "./raw.ts"

/** Something that failed on a node: where (`lookup`, `turn`, `call narrate`), and the facts kept of it as they are. */
export interface Trouble {
  where: string
  code: string | null
  message: string
  detail: Obj
}

export const troubleOf = (where: string, fault: Obj): Trouble => {
  const detail: Obj = {}
  for (const key of Object.keys(fault)) if (key !== "code" && key !== "message") detail[key] = fault[key]
  return {
    where,
    code: str(at<Fault>(fault, "code")) ?? null,
    message: str(at<Fault>(fault, "message")) ?? "",
    detail,
  }
}

export interface ToolCall {
  readonly name: string
  readonly status: string
  readonly input: unknown
  readonly fact: Obj
}
/** A node's reply in the order it was written. */
export interface Piece {
  readonly kind: string // "text" | "reasoning" | "tool"
  readonly text: string
  readonly tool?: ToolCall
}

export const inputOf = (node: Obj): Obj => {
  const input = at<Turn>(node, "input")
  return isObj(input) ? input : {}
}

const textPiece = (part: Obj): Piece => ({
  kind: part["type"] === "reasoning" ? "reasoning" : "text",
  text: str(part["text"]) ?? "",
})

export const piecesOf = (node: Obj): Piece[] => {
  const out: Piece[] = []
  const reply = at<Turn>(node, "reply")
  if (typeof reply === "string") out.push({ kind: "text", text: reply })
  for (const part of objs(reply)) out.push(textPiece(part))
  for (const step of objs(at<ChatTurn>(node, "steps")))
    for (const part of objs(at<ChatStepFact>(step, "parts"))) {
      const fact = at<Extract<ChatStepPart, { type: "tool-call" }>>(part, "call")
      if (part["type"] !== "tool-call" || !isObj(fact)) {
        out.push(textPiece(part))
        continue
      }
      const name = str(at<ChatToolCallFact>(fact, "name")) ?? "?"
      const status = str(at<ChatToolCallFact>(fact, "status")) ?? "?"
      out.push({ kind: "tool", text: "", tool: { name, status, input: at<ChatToolCallFact>(fact, "input"), fact } })
    }
  return out
}

/** The prose the node reads as: the polished take while it is shown, else what the narrator or the model wrote. */
export const proseOf = (node: Obj): string => {
  const polished = at<Turn>(node, "polished")
  if (isObj(polished) && at<Polished>(polished, "shown") === true) return str(at<Polished>(polished, "text")) ?? ""
  const texts: string[] = []
  for (const p of piecesOf(node)) if (p.kind === "text" && p.text) texts.push(p.text)
  return texts.join(Array.isArray(at<ChatTurn>(node, "steps")) ? "\n\n" : "")
}

const statusOf = (node: Obj): string => {
  const status = str(at<Turn>(node, "proseStatus")) ?? str(at<ChatTurn>(node, "status"))
  if (status !== undefined) return status
  const end = str(node["end"])
  if (end === "stopped" || end === "truncated") return end
  return proseOf(node) ? "generated" : "omitted"
}

export interface Stage {
  readonly name: string
  readonly record: Obj
  readonly status: string
}
export const stagesOf = (node: Obj): Stage[] => {
  const out: Stage[] = []
  const stages = at<Turn>(node, "stages")
  if (isObj(stages))
    for (const name of Object.keys(stages)) {
      const record = stages[name]
      if (isObj(record)) out.push({ name, record, status: str(at<StageRecord>(record, "status")) ?? "?" })
    }
  return out
}

/** The node's own failures: its turn's fault, and each stage that failed on it. A tool call that failed is the model's
 *  to recover from, and is counted apart. */
const troublesOf = (node: Obj, status: string): Trouble[] => {
  const out: Trouble[] = []
  const fault = at<ChatTurn>(node, "fault")
  if (isObj(fault)) out.push(troubleOf("turn", fault))
  for (const s of stagesOf(node)) {
    if (s.status !== "failed") continue
    const detail: Obj = {}
    const products = at<StageRecord>(s.record, "failedProducts")
    if (products !== undefined) detail["failedProducts"] = products
    out.push({
      where: s.name,
      code: str(at<StageRecord>(s.record, "code")) ?? null,
      message: str(at<StageRecord>(s.record, "error")) ?? "",
      detail,
    })
  }
  if (status === "failed" && !out.length) out.push({ where: "turn", code: null, message: "", detail: {} })
  return out
}

const isFilled = (v: unknown): boolean => Array.isArray(v) && (v as unknown[]).length > 0
/** The turn boundary the listings count by (runtime journal.ts `isTurnInput`). */
const isTurn = (input: Obj): boolean => {
  if (str(at<TurnInput>(input, "text"))) return true
  if (at<TurnInput>(input, "note") !== undefined && at<TurnInput>(input, "note") !== null) return true
  return (
    isFilled(at<TurnInput>(input, "invoke")) ||
    isFilled(at<TurnInput>(input, "attachments")) ||
    isFilled(at<TurnInput>(input, "refs"))
  )
}

const EXCERPT = 48
const excerptOf = (node: Obj, input: Obj): string => {
  const said = (str(at<TurnInput>(input, "text")) || str(at<TurnInput>(input, "note")) || proseOf(node)).slice(0, 400)
  const line = said.replace(/\s+/g, " ").trim()
  const chars = Array.from(line)
  return chars.length > EXCERPT ? `${chars.slice(0, EXCERPT).join("")}…` : line
}

/** A picture or a sound an outside tool made, as the node's records name it: by the role that made it for the turn, or
 *  by the chat's tool call that brought it. One an older library's text alone gives the address of is no record's. */
export interface MediaFact {
  readonly kind: string // "image" | "audio"
  readonly from: string
  readonly item: string | null
  readonly label: string | null
  readonly mime: string
  readonly hash: string
}
type Placed = NonNullable<GeneratedMedia["illustrations"]>[number]
export const mediaOf = (node: Obj): MediaFact[] => {
  const out: MediaFact[] = []
  const add = (kind: string, from: string, m: Obj) => {
    const hash = str(at<Placed>(m, "hash"))
    if (hash === undefined) return
    const item = str(at<Placed>(m, "itemId")) ?? null
    out.push({
      kind,
      from,
      item,
      label: str(at<Placed>(m, "label")) ?? null,
      mime: str(at<Placed>(m, "mime")) ?? "?",
      hash,
    })
  }
  const made = at<Turn>(node, "generatedMedia")
  if (isObj(made)) {
    for (const m of objs(at<GeneratedMedia>(made, "illustrations"))) add("image", str(at<Placed>(m, "agent")) ?? "?", m)
    for (const m of objs(at<GeneratedMedia>(made, "audio"))) add("audio", str(at<Placed>(m, "agent")) ?? "?", m)
  }
  for (const p of piecesOf(node))
    if (p.tool)
      for (const m of objs(at<ChatToolCallFact>(p.tool.fact, "media")))
        add(str(at<MediaAsset>(m, "kind")) ?? "?", p.tool.name, m)
  return out
}

/** What is kept of a node once its JSON is let go: a library is read a row at a time. */
export interface NodeFacts {
  readonly id: number
  readonly parent: number | null
  readonly bytes: number
  readonly status: string
  readonly sibling: string | null
  readonly isTurn: boolean
  readonly excerpt: string
  readonly troubles: Trouble[]
  readonly tools: number
  readonly toolFailures: number
  readonly media: number
  readonly names: string[] // the hashes it names
}

export const factsOf = (id: number, parent: number | null, bytes: number, node: Obj): NodeFacts => {
  const input = inputOf(node)
  const status = statusOf(node)
  let tools = 0
  let toolFailures = 0
  for (const p of piecesOf(node))
    if (p.tool) {
      tools++
      if (p.tool.status === "failed") toolFailures++ // not one denied or stopped
    }
  const names: string[] = []
  for (const n of namedBy(node)) if (!names.includes(n.hash)) names.push(n.hash)
  return {
    id,
    parent,
    bytes,
    status,
    sibling: str(at<Turn>(node, "sibling")) ?? null,
    isTurn: isTurn(input),
    excerpt: excerptOf(node, input),
    troubles: troublesOf(node, status),
    tools,
    toolFailures,
    media: mediaOf(node).length,
    names,
  }
}

/** A text kept outside the node, and what the node calls it. */
export interface Named {
  readonly kind: string // the edge's name in a library: "note" | "tool" | "attachment"
  readonly role: string
  readonly hash: string
}

export const notesOf = (node: Obj): { op: Obj; note?: Obj }[] => {
  const out: { op: Obj; note?: Obj }[] = []
  for (const op of objs(at<Turn>(node, "noteOps"))) {
    const note = at<Extract<NoteDeltaOp, { op: "upsert" }>>(op, "note")
    out.push(isObj(note) ? { op, note } : { op })
  }
  return out
}

type InlineOutput = Extract<ToolOutputPayload, { storage: "inline" }>
type BlobOutput = Extract<ToolOutputPayload, { storage: "blob" }>
/** The tool output a call keeps apart, by its hash. */
export const outputHash = (fact: Obj): string | undefined => {
  const output = at<ChatToolCallFact>(fact, "output")
  return isObj(output) && at<BlobOutput>(output, "storage") === "blob" ? str(at<BlobOutput>(output, "hash")) : undefined
}
export const systemPromptHash = (node: Obj): string | undefined => {
  const run = at<ChatTurn>(node, "run")
  return isObj(run) ? str(at<NonNullable<ChatTurn["run"]>>(run, "systemPromptHash")) : undefined
}

/** Every hash a node names, as the library's edges keep them (sqlite-refs.ts `REFS`). */
export const namedBy = (node: Obj): Named[] => {
  const out: Named[] = []
  const add = (kind: string, role: string, hash: string | undefined) => {
    if (hash) out.push({ kind, role, hash })
  }
  for (const a of objs(at<TurnInput>(inputOf(node), "attachments")))
    add("attachment", str(at<TextAttachment>(a, "name")) ?? "attachment", str(at<TextAttachment>(a, "hash")))
  for (const { note } of notesOf(node))
    if (note) {
      const key = str(at<NoteMeta>(note, "key")) ?? "note"
      add("note", key, str(at<NoteMeta>(note, "bodyHash")))
      add("note", `${key} (replaced)`, str(at<NoteMeta>(note, "supersedes")))
    }
  for (const note of objs(at<Turn>(node, "recalledNotes")))
    add(
      "note",
      `${str(at<NoteRecallSnapshot>(note, "key")) ?? "note"} (recalled)`,
      str(at<NoteRecallSnapshot>(note, "bodyHash")),
    )
  add("tool", "system prompt", systemPromptHash(node))
  for (const p of piecesOf(node)) if (p.tool) add("tool", `${p.tool.name} output`, outputHash(p.tool.fact))
  return out
}

/** A tool call's output as its node holds it: whole when it was small, else its two ends around what was left out. */
export const inlineOutput = (fact: Obj): string => {
  const output = at<ChatToolCallFact>(fact, "output")
  if (!isObj(output)) return ""
  const storage = str(at<BlobOutput>(output, "storage"))
  if (storage === "inline") return textOf(at<InlineOutput>(output, "value"))
  if (storage !== "blob") return json(output)
  return `${str(at<BlobOutput>(output, "head")) ?? ""}\n…\n${str(at<BlobOutput>(output, "tail")) ?? ""}`
}

export const usageLine = (usage: unknown): string => {
  if (!isObj(usage)) return ""
  const parts: string[] = []
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoning"]) {
    const n = num(usage[key])
    if (n) parts.push(`${key} ${n}`)
  }
  return parts.join(", ")
}
