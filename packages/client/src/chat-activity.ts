// What an agent's tool call is, in a reader's words (#352): the verb, the thing it touches and what came of it, read
// from the call's own input and output. The trace's rows, the live status beside the orb and an approval's title all
// say a call through `describe`, so one call reads the same wherever it shows. No DOM and no words here: verbs and
// results are dictionary keys, objects are the model's own text or a name the library gives for an id (`Names`).
import type { ChatLivePart, ChatLiveToolCall, ChatLiveStep } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { OrbState } from "thinking-orbs/engine"
import type { Key } from "./i18n.ts"

export type TargetKind = "routing" | "provider" | "persona" | "hat" | "pack" | "card"
/** A library row's name by its kind and id; none for one the library no longer has (the id is shown instead). */
export type Names = (kind: TargetKind, id: string) => string | undefined

export interface Phrase {
  readonly key: Key
  readonly params?: Readonly<Record<string, string | number>>
}
export interface Line {
  readonly orb: OrbState
  readonly verb: Key
  /** The verb while the model is still writing the call's arguments, when that reads differently. */
  readonly writing?: Key
  /** What the call touches: a name, a query, a path. The model's or the library's own text, never translated. */
  readonly object?: string
  /** A kind of thing in the interface's words, where the call names a kind and no row (the routing). */
  readonly kinds?: readonly Key[]
  readonly result?: Phrase
  /** The result is a finding that went against the model (a card that does not validate): drawn as a caution. */
  readonly amiss?: boolean
}

type Rec = Readonly<Record<string, unknown>>
const rec = (v: unknown): Rec => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {})
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined)
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : [])
const count = (key: Key, n: number): Phrase => ({ key, params: { n } })

const KIND: Record<TargetKind, Key> = {
  routing: "settings.routing",
  provider: "settings.providers",
  persona: "settings.personas",
  hat: "settings.templates",
  pack: "settings.packs",
  card: "settings.cards",
}
const isKind = (v: unknown): v is TargetKind => typeof v === "string" && Object.hasOwn(KIND, v)

const few = (items: readonly string[], max = 3): string | undefined =>
  items.length ? items.slice(0, max).join(" · ") + (items.length > max ? ` +${items.length - max}` : "") : undefined

/** A write's target as the reader knows it: the row's name, else its id; the routing is the one row of its kind. */
const target = (v: unknown, names: Names): { object?: string; kinds?: readonly Key[] } => {
  const { kind, id } = rec(v)
  if (!isKind(kind)) return {}
  if (kind === "routing") return { kinds: [KIND.routing] }
  const name = str(id) && (names(kind, id as string) ?? (id as string))
  return name ? { object: name, kinds: [KIND[kind]] } : { kinds: [KIND[kind]] }
}

const card = (v: unknown, names: Names): string | undefined => {
  if (typeof v === "string") return names("card", v) ?? str(v)
  const c = rec(v)
  return str(c["title"]) ?? (str(c["id"]) && (names("card", c["id"] as string) ?? (c["id"] as string)))
}

export const retiredDrafts = (turns: readonly { steps: readonly ChatLiveStep[] }[]) => {
  const retired = new Map<string, "replaced" | "withdrawn">()
  for (const { steps } of turns)
    for (const { parts } of steps)
      for (const part of parts) {
        if (part.type !== "tool-call") continue
        const c = part.call
        if (c.status !== "completed") continue
        const output = c.output?.storage === "inline" ? rec(c.output.value) : {}
        if (c.name === "cards_draft") {
          // A large diff can put the output in a blob. A new draft id confirms the edit succeeded.
          const id = str(output["replaced"]) ?? (c.draftId && str(rec(rec(c.input)["edit"])["draft"]))
          if (id) retired.set(id, "replaced")
        } else if (c.name === "cards_discard") {
          const id = str(output["withdrawn"])
          if (id) retired.set(id, "withdrawn")
        }
      }
  return retired
}

const validated = (out: Rec): Pick<Line, "result" | "amiss"> => {
  if (typeof out["ok"] !== "boolean") return {}
  const errors = typeof out["errors"] === "number" ? out["errors"] : 0
  const warnings = typeof out["warnings"] === "number" ? out["warnings"] : 0
  if (errors) return { result: count("trace.errors", errors), amiss: true }
  if (warnings) return { result: count("trace.warnings", warnings) }
  return out["ok"] ? { result: { key: "trace.passed" } } : { result: { key: "trace.rejected" }, amiss: true }
}

/** A call as one line. Its input is read as the model wrote it, so every field may be missing or of another type. */
export const describe = (call: Pick<ChatLiveToolCall, "name" | "input" | "output">, names: Names): Line => {
  const i = rec(call.input)
  const o = call.output?.storage === "inline" ? rec(call.output.value) : {}
  switch (call.name) {
    case "docs_list":
      return {
        orb: "searching",
        verb: "trace.docsList",
        ...(Array.isArray(o["pages"]) && { result: count("trace.pages", o["pages"].length) }),
      }
    case "docs_search":
      return {
        orb: "searching",
        verb: "trace.docsSearch",
        object: str(i["query"]),
        ...(Array.isArray(o["hits"]) && { result: count("trace.hits", o["hits"].length) }),
      }
    case "docs_read":
      return { orb: "searching", verb: "trace.docsRead", object: str(o["title"]) ?? str(i["id"]) }
    case "catalog_search":
      return {
        orb: "searching",
        verb: "trace.catalogSearch",
        object: str(i["query"]),
        ...(Array.isArray(o["results"]) && { result: count("trace.hits", o["results"].length) }),
      }
    case "catalog_inspect":
      return {
        orb: "searching",
        verb: "trace.catalogInspect",
        object: few(list(i["names"]).filter((n) => typeof n === "string")),
      }
    case "config_read": {
      // the settings it names, by the names its answer gives them; with none named it reads them all
      const ids = list(i["ids"]).filter((v): v is string => typeof v === "string")
      const read = list(o["targets"]).map(rec)
      const named = ids
        .filter((id) => id !== "routing")
        .map((id) => {
          const t = read.find((r) => r["id"] === id)
          const kind = t?.["kind"]
          return str(t?.["name"]) ?? (isKind(kind) ? names(kind, id) : undefined) ?? id
        })
      return {
        orb: "searching",
        verb: "trace.configRead",
        ...(named.length && { object: few(named) }),
        ...(ids.includes("routing") && { kinds: [KIND.routing] }),
      }
    }
    case "config_propose": {
      const problems = list(o["problems"]).length
      return {
        orb: "shaping",
        verb: "trace.configPropose",
        ...target(i["target"], names),
        ...(typeof o["ok"] === "boolean" &&
          (o["ok"]
            ? { result: count("trace.changes", list(o["changes"]).length) }
            : { result: count("trace.problems", problems), amiss: true })),
      }
    }
    case "config_apply":
      return {
        orb: "shaping",
        verb: "trace.configApply",
        ...target(i["target"], names),
        ...(Array.isArray(i["changes"]) && { result: count("trace.changes", i["changes"].length) }),
      }
    case "receipts_list":
      return {
        orb: "searching",
        verb: "trace.receiptsList",
        ...(Array.isArray(o["receipts"]) && { result: count("trace.records", o["receipts"].length) }),
      }
    case "receipts_undo": {
      const r = rec(o["receipt"])
      return {
        orb: "shaping",
        verb: "trace.receiptsUndo",
        ...target({ kind: r["targetKind"], id: r["targetId"] }, names),
      }
    }
    case "cards_read":
      return { orb: "searching", verb: "trace.cardsRead", object: card(i["card"], names) }
    case "cards_validate":
      return { orb: "solving", verb: "trace.cardsValidate", object: card(i["card"], names), ...validated(o) }
    case "cards_discard":
      return { orb: "shaping", verb: "trace.cardsDiscard", object: str(i["draft"]) }
    case "cards_draft":
      return {
        orb: "shaping",
        verb: "trace.cardsDraft",
        writing: "trace.cardsDraftWriting",
        object:
          str(rec(o["draft"])["title"]) ??
          str(rec(o["draft"])["card"]) ??
          card(i["card"] ?? rec(i["edit"])["card"], names) ??
          str(rec(i["edit"])["draft"]),
        ...(o["ok"] === false && validated(o)),
      }
    case "prompt_preview":
      return {
        orb: "solving",
        verb: "trace.promptPreview",
        object: card(i["card"], names),
        ...(Array.isArray(o["messages"]) && { result: count("trace.messages", o["messages"].length) }),
      }
    case "world_act":
      return { orb: "solving", verb: "trace.worldAct", object: str(rec(i["action"])["type"]) }
    case "world_holds":
      return {
        orb: "solving",
        verb: "trace.worldHolds",
        ...(typeof o["holds"] === "boolean" && { result: { key: o["holds"] ? "trace.holds" : "trace.holdsNot" } }),
      }
    case "world_patch":
      return {
        orb: "solving",
        verb: "trace.worldPatch",
        ...(Array.isArray(i["patches"]) && { result: count("trace.changes", i["patches"].length) }),
      }
    case "world_story":
      return {
        orb: "solving",
        verb: "trace.worldStory",
        ...(Array.isArray(o["cues"]) && { result: count("trace.cues", o["cues"].length) }),
      }
    case "code_run": {
      // The script's own calls into the host are what it did; a script that only computes says its first line.
      const ran = list(o["calls"]).flatMap((c) => str(rec(c)["name"]) ?? [])
      const failed = list(o["calls"]).filter((c) => rec(c)["status"] === "error").length
      return {
        orb: "solving",
        verb: "trace.codeRun",
        writing: "trace.codeRunWriting",
        object: few([...new Set(ran)]),
        ...(failed && { result: count("trace.failedCalls", failed), amiss: true }),
      }
    }
    case "read_output":
      return { orb: "searching", verb: "trace.readOutput" }
    case "diagnostics_incident":
    case "diagnostics_messages":
      return { orb: "searching", verb: "trace.diagnostics" }
    default:
      return { orb: "working", verb: "trace.tool", object: call.name }
  }
}

/** What the run is doing now, for the line beside the orb. */
export type Now =
  /** Before anything of the turn has arrived: the request is with the model. */
  | { readonly at: "asking" }
  | { readonly at: "thinking" }
  /** The model is writing a call's arguments. */
  | { readonly at: "writing"; readonly line: Line }
  | { readonly at: "running"; readonly line: Line; readonly more: number }
  /** A call is held for the player's answer. */
  | { readonly at: "gated"; readonly line: Line }
  /** Between two model requests: the last results are in and the model is reading them. */
  | { readonly at: "digesting"; readonly line: Line; readonly more: number }

type Work = Exclude<ChatLivePart, { type: "text" }>
/** The line of a stretch of work in flight. A gate outranks a running call, a running call one being written, and a
 *  settled call is said as what the model is reading: the wait for the next request is the longest silence of a run,
 *  and it is about the results just in. */
export const now = (parts: readonly Work[], names: Names, gated: ReadonlySet<string>): Now => {
  const calls = parts.flatMap((p) => (p.type === "tool-call" ? [p.call] : []))
  const held = calls.find((c) => gated.has(c.toolCallId))
  if (held) return { at: "gated", line: describe(held, names) }
  const running = calls.filter((c) => c.status === "running" || c.status === "called")
  if (running.length) return { at: "running", line: describe(running[0], names), more: running.length - 1 }
  const writing = calls.findLast((c) => c.status === "input")
  if (writing) return { at: "writing", line: describe(writing, names) }
  const last = parts.at(-1)
  if (!last) return { at: "asking" }
  if (last.type === "reasoning") return { at: "thinking" }
  // the calls of the step just ended: every settled call since the last reasoning
  let from = parts.length - 1
  while (from > 0 && parts[from - 1].type === "tool-call") from--
  return { at: "digesting", line: describe(last.call, names), more: parts.length - 1 - from }
}
