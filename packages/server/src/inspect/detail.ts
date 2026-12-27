// One node in full, for `turn` and `failed`: what it was asked, how each stage and each tool call went, what failed, and
// every text it names by hash read back in its place. A field with no place of its own here is still shown, by its name
// and its JSON, so nothing a node keeps goes unsaid.
import type { ChatToolCallFact } from "@effect-tavern/runtime/src/chat.ts"
import type { NoteDeltaOp, NoteMeta, NoteRecallSnapshot } from "@effect-tavern/runtime/src/context-engine/notes.ts"
import type { Turn } from "@effect-tavern/runtime/src/journal.ts"
import type { TextAttachment, TurnInput } from "@effect-tavern/runtime/src/prompt-input.ts"
import type { Call, ChatCall } from "@effect-tavern/runtime/src/session.ts"
import {
  inlineOutput,
  inputOf,
  notesOf,
  outputHash,
  piecesOf,
  proseOf,
  stagesOf,
  systemPromptHash,
  troubleOf,
  type NodeFacts,
  type Trouble,
} from "./facts.ts"
import { at, bytesOf, cut, isObj, json, num, objs, str, textOf, TEXT_CHARS, type Cut, type Obj } from "./raw.ts"
import type { FiledCallRow, RawNode, TreeSource } from "./source.ts"
import { childrenOf, placeOf, type Tree } from "./tree.ts"

/** A text kept by hash, read back: `found` false when the file does not hold it, and then what the node says of it. */
export interface NamedText {
  name: string
  about: string
  hash: string | null
  bytes: number
  found: boolean
  text: Cut
}
/** A step of the turn in its order: a stage's outcome, a passage of text or reasoning, a tool call. */
export interface Step {
  kind: string // "stage" | "text" | "reasoning" | "tool"
  name: string
  status: string
  ms: number | null
  input: Cut | null
  output: Cut | null
  /** The hash of an output kept apart. */
  hash: string | null
  error: Trouble | null
}
export interface CallView {
  seq: number
  phase: string
  model: string | null
  task: string | null
  at: number | null
  ms: number | null
  usage: unknown
  finish: string | null
  troubles: Trouble[]
  request: Cut
  /** Where each message of the request came from (runtime trace.ts `MessageTrace`), and what was left out of it
   *  (`OmittedItem`), as filed. */
  trace: Obj[]
  omitted: Obj[]
  reply: Cut
}
export interface Detail {
  conversation: number | null
  node: number
  parent: number | null
  children: number[]
  turn: number
  onHead: boolean
  leaves: number | null
  status: string
  sibling: string | null
  bytes: number
  input: { text: Cut; note: Cut | null; invoke: unknown; refs: unknown }
  attachments: NamedText[]
  prose: Cut
  steps: Step[]
  troubles: Trouble[]
  systemPrompt: NamedText | null
  notes: NamedText[]
  calls: CallView[]
  fields: { key: string; bytes: number; value: Cut }[]
}

type Upsert = Extract<NoteDeltaOp, { op: "upsert" }>
type Clip = (s: string) => Cut
export const clipOf =
  (full: boolean): Clip =>
  (s) =>
    cut(s, full ? 0 : TEXT_CHARS)

/** What has a place of its own in the report, by the node's keys. */
const PLACED = new Set<string>([
  "id",
  "parent",
  "input",
  "proseStatus",
  "status",
  "sibling",
  "reply",
  "polished",
  "stages",
  "steps",
  "fault",
  "noteOps",
  "recalledNotes",
])

const namedText = (
  source: TreeSource,
  clip: Clip,
  name: string,
  about: string,
  hash: string,
  instead: string,
): NamedText => {
  const body = source.body(hash)
  const text = body ?? instead
  return { name, about, hash, bytes: bytesOf(text), found: body !== undefined, text: clip(text) }
}

const attachmentsOf = (source: TreeSource, input: Obj, clip: Clip): NamedText[] =>
  objs(at<TurnInput>(input, "attachments")).map((a) => {
    const name = str(at<TextAttachment>(a, "name")) ?? "attachment"
    const type = str(at<TextAttachment>(a, "mediaType")) ?? ""
    const inline = str(at<TextAttachment>(a, "text"))
    const hash = str(at<TextAttachment>(a, "hash"))
    const preview = str(at<TextAttachment>(a, "preview")) ?? ""
    if (inline !== undefined || hash === undefined) {
      const text = inline ?? preview
      return {
        name,
        about: type,
        hash: hash ?? null,
        bytes: bytesOf(text),
        found: inline !== undefined,
        text: clip(text),
      }
    }
    return namedText(source, clip, name, type, hash, preview)
  })

const notesIn = (source: TreeSource, node: Obj, clip: Clip): NamedText[] => {
  const out: NamedText[] = []
  for (const { op, note } of notesOf(node)) {
    const what = str(at<Upsert>(op, "op")) ?? "?"
    if (!note) {
      const key = str(op["key"]) ?? "?"
      out.push({ name: key, about: what, hash: null, bytes: 0, found: true, text: clip("") })
      continue
    }
    const key = str(at<NoteMeta>(note, "key")) ?? "?"
    const summary = str(at<NoteMeta>(note, "summary")) ?? ""
    out.push(namedText(source, clip, key, `${what}: ${summary}`, str(at<NoteMeta>(note, "bodyHash")) ?? "", ""))
    const old = str(at<NoteMeta>(note, "supersedes"))
    if (old) out.push(namedText(source, clip, key, "replaced", old, ""))
  }
  for (const note of objs(at<Turn>(node, "recalledNotes"))) {
    const summary = str(at<NoteRecallSnapshot>(note, "summary")) ?? ""
    const hash = str(at<NoteRecallSnapshot>(note, "bodyHash")) ?? ""
    out.push(namedText(source, clip, str(at<NoteRecallSnapshot>(note, "key")) ?? "?", `recalled: ${summary}`, hash, ""))
  }
  return out
}

/** The order a turn's stages run in; one this list does not know comes after them. */
const ORDER = ["lookup", "narrate", "polish", "record", "theater", "passage"]
const rank = (name: string): number => (ORDER.includes(name) ? ORDER.indexOf(name) : ORDER.length)

const stepsOf = (source: TreeSource, node: Obj, facts: NodeFacts, clip: Clip): Step[] => {
  const out: Step[] = []
  const plainStep = (kind: string, name: string, status: string, output: Cut | null): Step => ({
    kind,
    name,
    status,
    ms: null,
    input: null,
    output,
    hash: null,
    error: null,
  })
  for (const s of stagesOf(node).sort((a, b) => rank(a.name) - rank(b.name))) {
    const step = plainStep("stage", s.name, s.status, null)
    out.push({ ...step, error: facts.troubles.find((t) => t.where === s.name) ?? null })
  }
  for (const p of piecesOf(node)) {
    if (!p.tool) {
      if (p.text) out.push(plainStep(p.kind, "", "", clip(p.text)))
      continue
    }
    const { fact } = p.tool
    const hash = outputHash(fact)
    const error = at<ChatToolCallFact>(fact, "error")
    out.push({
      kind: "tool",
      name: p.tool.name,
      status: p.tool.status,
      ms: num(at<ChatToolCallFact>(fact, "ms")) ?? null,
      input: clip(textOf(p.tool.input)),
      output: clip((hash ? source.body(hash) : undefined) ?? inlineOutput(fact)),
      hash: hash ?? null,
      error: isObj(error) ? troubleOf(p.tool.name, error) : null,
    })
  }
  return out
}

/** What a model call failed with: the upstream's refusal, and a request refused before it left. */
export const callTroubles = (call: Obj): Trouble[] => {
  const out: Trouble[] = []
  const where = `call ${str(at<Call>(call, "phase")) ?? "?"}`
  const fault = at<Call>(call, "fault")
  const wire = at<Call>(call, "wireError")
  if (isObj(fault)) out.push(troubleOf(where, fault))
  if (isObj(wire)) out.push(troubleOf(`${where} before it was sent`, wire))
  return out
}

const callView = ({ seq, call, problem }: FiledCallRow, clip: Clip): CallView => {
  const c: Obj = call ?? {}
  const step = num(at<ChatCall>(c, "step"))
  const tool = at<Call>(c, "tool")
  const sent = tool === undefined ? at<Call>(c, "msgs") : { msgs: at<Call>(c, "msgs"), tool }
  return {
    seq,
    phase: `${str(at<Call>(c, "phase")) ?? "?"}${step === undefined ? "" : ` step ${step}`}`,
    model: str(at<Call>(c, "model")) ?? null,
    task: str(at<Call>(c, "task")) ?? str(at<Call>(c, "product")) ?? str(at<Call>(c, "via")) ?? null,
    at: num(at<Call>(c, "at")) ?? null,
    ms: num(at<Call>(c, "ms")) ?? null,
    usage: at<Call>(c, "usage") ?? null,
    finish: str(at<ChatCall>(c, "finishReason")) ?? null,
    troubles: call ? callTroubles(c) : [{ where: "call", code: null, message: `unreadable: ${problem}`, detail: {} }],
    request: clip(textOf(sent)),
    trace: objs(at<Call>(c, "trace")),
    omitted: objs(at<Call>(c, "omitted")),
    reply: clip(textOf(at<Call>(c, "out"))),
  }
}

export const detailOf = (source: TreeSource, tree: Tree, node: RawNode, facts: NodeFacts, clip: Clip): Detail => {
  const raw = node.json
  const input = inputOf(raw)
  const note = str(at<TurnInput>(input, "note"))
  const prompt = systemPromptHash(raw)
  const place = placeOf(tree, node.id)
  return {
    conversation: tree.conversation.id,
    node: node.id,
    parent: node.parent,
    children: childrenOf(tree, node.id),
    turn: place.turn,
    onHead: place.onHead,
    leaves: place.leaves,
    status: facts.status,
    sibling: facts.sibling,
    bytes: node.bytes,
    input: {
      text: clip(str(at<TurnInput>(input, "text")) ?? ""),
      note: note === undefined ? null : clip(note),
      invoke: at<TurnInput>(input, "invoke") ?? null,
      refs: at<TurnInput>(input, "refs") ?? null,
    },
    attachments: attachmentsOf(source, input, clip),
    prose: clip(proseOf(raw)),
    steps: stepsOf(source, raw, facts, clip),
    troubles: facts.troubles,
    systemPrompt: prompt ? namedText(source, clip, "system prompt", "", prompt, "") : null,
    notes: notesIn(source, raw, clip),
    calls: source.calls(tree.conversation, node.id).map((row) => callView(row, clip)),
    fields: Object.keys(raw)
      .filter((key) => !PLACED.has(key))
      .map((key) => {
        const text = json(raw[key])
        return { key, bytes: bytesOf(text), value: clip(text) }
      }),
  }
}
