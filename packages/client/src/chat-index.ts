// Conversation-scoped indexing and visual batching for Agent trace (#352): builds the draft/receipt name maps in one
// pass over the chosen branch's turns, and folds consecutive batchable read/simulation calls into compact groups.
import type {
  ChatLivePart,
  ChatLiveStep,
  ChatLiveToolCall,
  ChatLiveTurn,
} from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { TargetKind } from "./chat-activity.ts"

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

type Rec = Readonly<Record<string, unknown>>
const rec = (v: unknown): Rec => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {})
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined)
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : [])
const KINDS = new Set<string>(["agent", "routing", "provider", "persona", "hat", "pack", "card"])
const isKind = (v: unknown): v is TargetKind => typeof v === "string" && KINDS.has(v)

/** Operations safe to visually fold when called consecutively 2+ times in a chain. */
const BATCHABLE = new Set([
  "read_output",
  "docs_read",
  "cards_read",
  "docs_search",
  "conversation_search",
  "conversation_read",
  "cards_validate",
  "cards_unroll",
  "attachments_read",
  "prompt_preview",
  "world_act",
  "world_holds",
  "world_patch",
  "world_story",
])

export type TraceEntry =
  | { readonly type: "reasoning"; readonly text: string; readonly ms?: number }
  | { readonly type: "tool-call"; readonly call: ChatLiveToolCall }
  | { readonly type: "batch"; readonly name: string; readonly calls: readonly ChatLiveToolCall[] }

/** Fold consecutive calls of the same batchable read/simulation tool into compact batch entries. */
export const groupTraceParts = (parts: readonly Exclude<ChatLivePart, { type: "text" }>[]): TraceEntry[] => {
  const out: TraceEntry[] = []
  let i = 0
  while (i < parts.length) {
    const part = parts[i]
    if (part.type === "reasoning") {
      out.push(part)
      i++
      continue
    }
    const name = part.call.name
    if (BATCHABLE.has(name)) {
      let j = i + 1
      while (
        j < parts.length &&
        parts[j].type === "tool-call" &&
        (parts[j] as { call: ChatLiveToolCall }).call.name === name
      )
        j++
      if (j - i >= 2) {
        out.push({
          type: "batch",
          name,
          calls: parts.slice(i, j).map((p) => (p as { call: ChatLiveToolCall }).call),
        })
        i = j
        continue
      }
    }
    out.push(part)
    i++
  }
  return out
}

/** What a `cards_draft` call left: the draft it made, and the one that draft takes the place of. */
const draftStep = (c: ChatLiveToolCall): { made?: string; replaced?: string } => {
  if (c.name !== "cards_draft" || c.status !== "completed") return {}
  const output = c.output?.storage === "inline" ? rec(c.output.value) : {}
  const made = c.draftId ?? str(rec(output["draft"])["id"])
  // A large diff can put the output in a blob. A new draft id confirms the edit succeeded.
  const replaced = str(output["replaced"]) ?? (made ? str(rec(rec(c.input)["edit"])["draft"]) : undefined)
  return { ...(made && { made }), ...(replaced && { replaced }) }
}

/** The drafts a later call of the same run of work took the place of: steps on the way to the one that stands. */
export const supersededDrafts = (calls: readonly ChatLiveToolCall[]): ReadonlySet<string> =>
  new Set(calls.flatMap((c) => draftStep(c).replaced ?? []))

/** Tool names whose completed calls populate `ChatIndex`. */
const INDEXED_TOOLS = new Set([
  "cards_draft",
  "cards_discard",
  "cards_list",
  "cards_read",
  "config_apply",
  "receipts_list",
  "receipts_undo",
])

interface IndexOps {
  readonly setRetired: (id: string, state: "replaced" | "withdrawn") => void
  readonly getDraft: (id: string) => DraftRef | undefined
  readonly putDraft: (id: string | undefined, ref: DraftRef) => void
  readonly putReceipt: (id: string | undefined, kind: unknown, targetId: unknown) => void
}

const applyTurn = (turn: { readonly steps: readonly ChatLiveStep[] }, ops: IndexOps): void => {
  for (const { parts } of turn.steps) {
    for (const part of parts) {
      if (part.type !== "tool-call") continue
      const c = part.call
      if (c.status !== "completed" || !INDEXED_TOOLS.has(c.name)) continue
      const input = rec(c.input)
      const output = c.output?.storage === "inline" ? rec(c.output.value) : {}
      if (c.name === "cards_draft") {
        const d = rec(output["draft"])
        const edit = rec(input["edit"])
        const { made, replaced } = draftStep(c)
        if (replaced) ops.setRetired(replaced, "replaced")
        const prior = replaced ? ops.getDraft(replaced) : undefined
        ops.putDraft(made, {
          title: str(d["title"]) ?? str(rec(input["card"])["title"]) ?? prior?.title,
          card: str(d["card"]) ?? str(edit["card"]) ?? str(rec(input["card"])["id"]) ?? prior?.card,
        })
      } else if (c.name === "cards_discard") {
        const id = str(output["withdrawn"])
        if (id) ops.setRetired(id, "withdrawn")
      } else if (c.name === "cards_list") {
        for (const entry of list(output["drafts"]).map(rec)) {
          ops.putDraft(str(entry["id"]), {
            title: str(entry["title"]),
            card: str(entry["edits"]) ?? str(entry["card"]),
          })
        }
      } else if (c.name === "cards_read") {
        const d = rec(output["draft"])
        const id = str(d["id"]) ?? str(input["draft"])
        if (id) {
          ops.putDraft(id, {
            title: str(d["title"]) ?? str(rec(output["card"])["title"]),
            card: str(d["edits"]) ?? str(d["card"]) ?? str(rec(output["card"])["id"]),
          })
        }
      } else if (c.name === "config_apply") {
        const r = rec(output["receipt"])
        const t = rec(input["target"])
        ops.putReceipt(c.receiptId ?? str(r["id"]), r["targetKind"] ?? t["kind"], r["targetId"] ?? t["id"])
      } else if (c.name === "receipts_list") {
        for (const view of list(output["receipts"]).map(rec)) {
          const r = rec(view["receipt"])
          ops.putReceipt(str(r["id"]), r["targetKind"], r["targetId"])
        }
      } else if (c.name === "receipts_undo") {
        const r = rec(output["receipt"])
        ops.putReceipt(str(r["id"]) ?? str(input["id"]), r["targetKind"], r["targetId"])
      }
    }
  }
}

/** Build the conversation's draft/receipt index in one pass over the chosen branch's turns. */
export const chatIndex = (turns: readonly { readonly steps: readonly ChatLiveStep[] }[]): ChatIndex => {
  const retired = new Map<string, "replaced" | "withdrawn">()
  const drafts = new Map<string, DraftRef>()
  const receipts = new Map<string, ReceiptTarget>()
  const ops: IndexOps = {
    setRetired: (id, state) => {
      retired.set(id, state)
    },
    getDraft: (id) => drafts.get(id),
    putDraft: (id, ref) => {
      if (!id || (!ref.title && !ref.card)) return
      const prev = drafts.get(id)
      drafts.set(id, {
        ...(ref.title || prev?.title ? { title: ref.title ?? prev?.title } : {}),
        ...(ref.card || prev?.card ? { card: ref.card ?? prev?.card } : {}),
      })
    },
    putReceipt: (id, kind, targetId) => {
      const tid = str(targetId)
      if (id && isKind(kind) && tid) receipts.set(id, { kind, id: tid })
    },
  }
  for (const turn of turns) applyTurn(turn, ops)
  return { retired, drafts, receipts }
}

/** Apply one turn onto `base`, copying maps only when entries change and returning `base` by reference on no-ops. */
export const extendChatIndex = (
  base: ChatIndex,
  turn: { readonly steps: readonly ChatLiveStep[] } | null | undefined,
): ChatIndex => {
  if (!turn || turn.steps.length === 0) return base
  let retired: Map<string, "replaced" | "withdrawn"> | undefined
  let drafts: Map<string, DraftRef> | undefined
  let receipts: Map<string, ReceiptTarget> | undefined
  applyTurn(turn, {
    setRetired: (id, state) => {
      const cur = (retired ?? base.retired).get(id)
      if (cur === state) return
      retired ??= new Map(base.retired)
      retired.set(id, state)
    },
    getDraft: (id) => (drafts ?? base.drafts).get(id),
    putDraft: (id, ref) => {
      if (!id || (!ref.title && !ref.card)) return
      const prev = (drafts ?? base.drafts).get(id)
      const title = ref.title ?? prev?.title
      const card = ref.card ?? prev?.card
      if (prev && prev.title === title && prev.card === card) return
      drafts ??= new Map(base.drafts)
      drafts.set(id, {
        ...(title ? { title } : {}),
        ...(card ? { card } : {}),
      })
    },
    putReceipt: (id, kind, targetId) => {
      const tid = str(targetId)
      if (!id || !isKind(kind) || !tid) return
      const prev = (receipts ?? base.receipts).get(id)
      if (prev && prev.kind === kind && prev.id === tid) return
      receipts ??= new Map(base.receipts)
      receipts.set(id, { kind, id: tid })
    },
  })
  if (!retired && !drafts && !receipts) return base
  return {
    retired: retired ?? base.retired,
    drafts: drafts ?? base.drafts,
    receipts: receipts ?? base.receipts,
  }
}

export const retiredDrafts = (turns: readonly { steps: readonly ChatLiveStep[] }[]) => chatIndex(turns).retired

const completedTools = (turn: ChatLiveTurn | null): readonly ChatLiveToolCall[] => {
  if (!turn) return []
  const out: ChatLiveToolCall[] = []
  for (const step of turn.steps) {
    for (const part of step.parts) {
      if (part.type === "tool-call" && part.call.status === "completed" && INDEXED_TOOLS.has(part.call.name))
        out.push(part.call)
    }
  }
  return out
}

/** True when two live turn snapshots carry the exact same completed indexed tool-call facts (all `chatIndex` inspects). */
export const sameCompletedTools = (a: ChatLiveTurn | null, b: ChatLiveTurn | null): boolean => {
  if (a === b) return true
  const ca = completedTools(a)
  const cb = completedTools(b)
  if (ca.length === 0 && cb.length === 0) return true
  if (!a || !b || a.id !== b.id) return false
  return ca.length === cb.length && ca.every((c, i) => c === cb[i])
}
