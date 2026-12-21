// What an agent's tool call is, in a reader's words (#352): the verb, the thing it touches and what came of it, read
// from the call's own input and output. The trace's rows, the live status beside the orb and an approval's title all
// say a call through `describe`, so one call reads the same wherever it shows. No DOM and no words here: verbs,
// errors and results are dictionary keys, objects are the model's own text or a name the library / conversation gives
// for an id (`Names`).
import type { ChatLivePart, ChatLiveToolCall, ChatLiveStep } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { OrbState } from "thinking-orbs/engine"
import type { Key } from "./i18n.ts"

export type TargetKind = "routing" | "provider" | "persona" | "hat" | "pack" | "card"
export type NameKind = TargetKind | "setting" | "draft" | "receipt"
/** A row's name by its kind and id (library assets, settings without a known kind, or conversation drafts/receipts). */
export type Names = (kind: NameKind, id: string) => string | undefined

export interface DraftRef {
  readonly title?: string
  readonly card?: string
}
export interface ReceiptTarget {
  readonly kind: TargetKind
  readonly id: string
}
/** Conversation-scoped index of drafts and receipts built in one pass over the active branch's turns. */
export interface ChatIndex {
  readonly retired: ReadonlyMap<string, "replaced" | "withdrawn">
  readonly drafts: ReadonlyMap<string, DraftRef>
  readonly receipts: ReadonlyMap<string, ReceiptTarget>
}

export const EMPTY_INDEX: ChatIndex = {
  retired: new Map(),
  drafts: new Map(),
  receipts: new Map(),
}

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
  /** Localized labels (e.g. a kind of setting, or the operations a script ran) when the line has no named object. */
  readonly kinds?: readonly Key[]
  /** Extra entries beyond `kinds` when a list was capped. */
  readonly kindsMore?: number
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

/** Structured tool error code -> short localized phrase for the compact trace row (raw messages stay in Body). */
const ERROR_KEYS: Readonly<Record<string, Key>> = {
  conflict: "chat.call.conflict",
  rejected: "chat.call.rejected",
  "sandbox-fault": "chat.call.scriptFailed",
  denied: "chat.call.denied",
  unavailable: "chat.call.unavailable",
  not_found: "chat.call.notFound",
  timeout: "chat.call.timeout",
  "no-model": "chat.call.noModel",
  "model-fault": "chat.call.modelFailed",
  "policy-conflict": "chat.call.rejected",
  "missing-established-facts": "chat.call.rejected",
  unreachable: "chat.call.unreachable",
}
export const errorKey = (code: string | undefined): Key => (code && ERROR_KEYS[code]) || "chat.call.failed"

/** Catalog operation names as localized trace verbs (used to summarize `code_run` calls without leaking op names). */
const VERB_OF_OP: Readonly<Record<string, Key>> = {
  "docs.list": "trace.docsList",
  "docs.search": "trace.docsSearch",
  "docs.read": "trace.docsRead",
  "catalog.search": "trace.catalogSearch",
  "catalog.inspect": "trace.catalogInspect",
  "config.read": "trace.configRead",
  "config.propose": "trace.configPropose",
  "config.apply": "trace.configApply",
  "receipts.list": "trace.receiptsList",
  "receipts.undo": "trace.receiptsUndo",
  "cards.list": "trace.cardsList",
  "cards.read": "trace.cardsRead",
  "cards.validate": "trace.cardsValidate",
  "cards.draft": "trace.cardsDraft",
  "cards.discard": "trace.cardsDiscard",
  "prompt.preview": "trace.promptPreview",
  "prompt.narrate": "trace.promptPreview",
  "prompt.offstage": "trace.promptPreview",
  "world.act": "trace.worldAct",
  "world.holds": "trace.worldHolds",
  "world.patch": "trace.worldPatch",
  "world.story": "trace.worldStory",
  "diagnostics.incident": "trace.diagnostics",
  "diagnostics.messages": "trace.diagnostics",
}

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

/** Resolve an opaque draft id (`d-...`) via the conversation index; never echo the raw id back to the user. */
const draftName = (v: unknown, names: Names): string | undefined => {
  const id = str(v)
  return id ? names("draft", id) : undefined
}

/** Build the conversation's draft/receipt index in one pass over the chosen branch's turns. */
export const chatIndex = (turns: readonly { steps: readonly ChatLiveStep[] }[]): ChatIndex => {
  const retired = new Map<string, "replaced" | "withdrawn">()
  const drafts = new Map<string, DraftRef>()
  const receipts = new Map<string, ReceiptTarget>()
  const putDraft = (id: string | undefined, ref: DraftRef) => {
    if (!id || (!ref.title && !ref.card)) return
    const prev = drafts.get(id)
    drafts.set(id, {
      ...(ref.title || prev?.title ? { title: ref.title ?? prev?.title } : {}),
      ...(ref.card || prev?.card ? { card: ref.card ?? prev?.card } : {}),
    })
  }
  const putReceipt = (id: string | undefined, kind: unknown, targetId: unknown) => {
    const tid = str(targetId)
    if (id && isKind(kind) && tid) receipts.set(id, { kind, id: tid })
  }
  for (const { steps } of turns)
    for (const { parts } of steps)
      for (const part of parts) {
        if (part.type !== "tool-call") continue
        const c = part.call
        if (c.status !== "completed") continue
        const input = rec(c.input)
        const output = c.output?.storage === "inline" ? rec(c.output.value) : {}
        if (c.name === "cards_draft") {
          const d = rec(output["draft"])
          const edit = rec(input["edit"])
          const draftId = c.draftId ?? str(d["id"])
          // A large diff can put the output in a blob. A new draft id confirms the edit succeeded.
          const replacedId = str(output["replaced"]) ?? (draftId ? str(edit["draft"]) : undefined)
          if (replacedId) retired.set(replacedId, "replaced")
          const prior = replacedId ? drafts.get(replacedId) : undefined
          putDraft(draftId, {
            title: str(d["title"]) ?? str(rec(input["card"])["title"]) ?? prior?.title,
            card: str(d["card"]) ?? str(edit["card"]) ?? str(rec(input["card"])["id"]) ?? prior?.card,
          })
        } else if (c.name === "cards_discard") {
          const id = str(output["withdrawn"])
          if (id) retired.set(id, "withdrawn")
        } else if (c.name === "cards_list") {
          for (const entry of list(output["drafts"]).map(rec)) {
            putDraft(str(entry["id"]), {
              title: str(entry["title"]),
              card: str(entry["edits"]) ?? str(entry["card"]),
            })
          }
        } else if (c.name === "cards_read") {
          const d = rec(output["draft"])
          const id = str(d["id"]) ?? str(input["draft"])
          if (id) {
            putDraft(id, {
              title: str(d["title"]) ?? str(rec(output["card"])["title"]),
              card: str(d["edits"]) ?? str(d["card"]) ?? str(rec(output["card"])["id"]),
            })
          }
        } else if (c.name === "config_apply") {
          const r = rec(output["receipt"])
          const t = rec(input["target"])
          putReceipt(c.receiptId ?? str(r["id"]), r["targetKind"] ?? t["kind"], r["targetId"] ?? t["id"])
        } else if (c.name === "receipts_list") {
          for (const view of list(output["receipts"]).map(rec)) {
            const r = rec(view["receipt"])
            putReceipt(str(r["id"]), r["targetKind"], r["targetId"])
          }
        } else if (c.name === "receipts_undo") {
          const r = rec(output["receipt"])
          putReceipt(str(r["id"]) ?? str(input["id"]), r["targetKind"], r["targetId"])
        }
      }
  return { retired, drafts, receipts }
}

export const retiredDrafts = (turns: readonly { steps: readonly ChatLiveStep[] }[]) => chatIndex(turns).retired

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
      // The settings it names, by the names its answer or the library gives them; with none named it reads them all.
      const ids = list(i["ids"]).filter((v): v is string => typeof v === "string")
      const read = list(o["targets"]).map(rec)
      const named = ids
        .filter((id) => id !== "routing")
        .map((id) => {
          const t = read.find((r) => r["id"] === id)
          const kind = t?.["kind"]
          return str(t?.["name"]) ?? (isKind(kind) ? names(kind, id) : undefined) ?? names("setting", id) ?? id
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
      const fromOut = target({ kind: r["targetKind"], id: r["targetId"] }, names)
      if (fromOut.object || fromOut.kinds) return { orb: "shaping", verb: "trace.receiptsUndo", ...fromOut }
      const id = str(i["id"])
      const known = id ? names("receipt", id) : undefined
      return { orb: "shaping", verb: "trace.receiptsUndo", ...(known && { object: known }) }
    }
    case "cards_list":
      return {
        orb: "searching",
        verb: "trace.cardsList",
        ...(Array.isArray(o["cards"]) && { result: count("trace.cards", o["cards"].length) }),
      }
    case "cards_read":
      return {
        orb: "searching",
        verb: "trace.cardsRead",
        object:
          str(rec(o["draft"])["title"]) ??
          str(rec(o["card"])["title"]) ??
          card(i["card"], names) ??
          draftName(i["draft"], names) ??
          card(rec(o["draft"])["card"], names),
      }
    case "cards_validate":
      return { orb: "solving", verb: "trace.cardsValidate", object: card(i["card"], names), ...validated(o) }
    case "cards_discard":
      return { orb: "shaping", verb: "trace.cardsDiscard", object: draftName(i["draft"], names) }
    case "cards_draft": {
      const d = rec(o["draft"])
      const edit = rec(i["edit"])
      return {
        orb: "shaping",
        verb: "trace.cardsDraft",
        writing: "trace.cardsDraftWriting",
        object:
          str(d["title"]) ??
          card(d["card"], names) ??
          card(i["card"] ?? edit["card"], names) ??
          draftName(edit["draft"], names),
        ...(o["ok"] === false && validated(o)),
      }
    }
    case "prompt_preview":
      return {
        orb: "solving",
        verb: "trace.promptPreview",
        object: card(i["card"], names) ?? draftName(i["draft"], names) ?? card(o["card"], names),
        ...(Array.isArray(o["messages"]) && { result: count("trace.messages", o["messages"].length) }),
      }
    case "world_act":
      return {
        orb: "solving",
        verb: "trace.worldAct",
        object: str(rec(i["action"])["type"]) ?? card(i["card"], names) ?? draftName(i["draft"], names),
      }
    case "world_holds":
      return {
        orb: "solving",
        verb: "trace.worldHolds",
        object: card(i["card"], names) ?? draftName(i["draft"], names),
        ...(typeof o["holds"] === "boolean" && { result: { key: o["holds"] ? "trace.holds" : "trace.holdsNot" } }),
      }
    case "world_patch":
      return {
        orb: "solving",
        verb: "trace.worldPatch",
        object: card(i["card"], names) ?? draftName(i["draft"], names),
        ...(Array.isArray(i["patches"]) && { result: count("trace.changes", i["patches"].length) }),
      }
    case "world_story":
      return {
        orb: "solving",
        verb: "trace.worldStory",
        object: card(i["card"], names) ?? draftName(i["draft"], names),
        ...(Array.isArray(o["cues"]) && { result: count("trace.cues", o["cues"].length) }),
      }
    case "code_run": {
      // The script's own calls into the host, translated to human verbs; unknown op names are skipped.
      const verbs = [
        ...new Set(
          list(o["calls"]).flatMap((c) => {
            const name = str(rec(c)["name"])
            return name && VERB_OF_OP[name] ? [VERB_OF_OP[name]] : []
          }),
        ),
      ]
      const failed = list(o["calls"]).filter((c) => rec(c)["status"] === "error").length
      return {
        orb: "solving",
        verb: "trace.codeRun",
        writing: "trace.codeRunWriting",
        ...(verbs.length && { kinds: verbs.slice(0, 3) }),
        ...(verbs.length > 3 && { kindsMore: verbs.length - 3 }),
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
