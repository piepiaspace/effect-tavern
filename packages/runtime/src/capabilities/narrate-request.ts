// The one preparation of a narrate request (#350): how every narrate request is made, a turn's call and its
// continuation, a passage's opening, a preview, and the baseline a path's window is read over before its lookup. It
// takes the request's materials, the history the request may carry (the epoch's model transcript) and the budget,
// assembles the request through the one assembly (prompt.ts `assembleNarrate`, `compileNarrate` for a preview), and
// reads it with the one meter (composition.ts), holding it to the budget's two bounds (budget.ts). The player's bound
// cuts the transcript as it is read, a pure function of the path (projection.ts `resolveDeterministicWindow`). The
// model's bound holds the whole request: while its input and the output cap pass the declared context, the cut moves
// on, by what each entry costs as it goes out (a turn's reasoning sent back, an interlude's wrapping: request.ts
// `historyMessage`), onto the same legal cuts and resting marks (counted from the epoch's start, so a smaller room
// never cuts earlier), and the request is assembled and read again; it only moves on, at most once per entry. With
// the history all cut and the request still over, it goes out as it is, its reading saying by how much: an estimate
// is no tokenizer, and the upstream is the one to refuse.
import { windowBudget, type RequestReading, type WindowBudget, type WindowView } from "../budget.ts"
import { inputComposition, inputTotal, messageTokens, type ComposedRequest } from "../composition.ts"
import type { Msg } from "../fragment.ts"
import type { NodeId } from "../ids.ts"
import { lastNode, narratorMessages, resolveDeterministicWindow, type TranscriptEntry } from "../projection.ts"
import { historyMessage } from "../request.ts"
import { tokens } from "../tokens.ts"
import type { OmittedItem } from "../trace.ts"
import {
  assembleNarrate,
  compileNarrate,
  type CompiledPrompt,
  type NarrateDocument,
  type NarrateDocumentInput,
  type NarratePromptInput,
} from "./prompt.ts"

/** The history a story's request may carry, and the budget it is held to. */
export interface Candidates {
  /** The epoch's model transcript (projection.ts `projectModelTranscript`); none on a passage's opening. */
  readonly entries: readonly TranscriptEntry[]
  /** How many of the epoch's nodes fall before a cut (none: 0). */
  readonly outside: (cutAfter: NodeId | undefined) => number
  readonly budget: WindowBudget
}

/** A request as prepared: as assembled, and its reading. */
export interface Prepared<D> {
  readonly request: D
  readonly reading: RequestReading
}

interface Fit {
  /** None: a caller's own history, carried as given (`given`). */
  readonly candidates?: Candidates | undefined
  readonly given: readonly Msg[]
  readonly budget: WindowBudget
  readonly reading: WindowView["reading"]
  readonly reasoningBack: boolean | undefined
}

type Cut = Omit<WindowView["cut"], "binds">

const priced = new WeakMap<TranscriptEntry, Map<boolean, number>>()
/** What an entry costs as it goes out, as the request it stands in reads it. */
const wireCost = (e: TranscriptEntry, reasoningBack: boolean) => {
  const known = priced.get(e) ?? new Map<boolean, number>()
  priced.set(e, known)
  const hit = known.get(reasoningBack)
  if (hit !== undefined) return hit
  let cost = 0
  for (const m of narratorMessages([e])) cost += messageTokens(historyMessage(m, { reasoningBack }).msg)
  known.set(reasoningBack, cost)
  return cost
}

const fit = <D extends ComposedRequest>(f: Fit, assemble: (history: readonly Msg[], cut: Cut) => D): Prepared<D> => {
  const { budget, candidates } = f
  const entries = candidates?.entries ?? []
  const n = entries.length
  const cutAt = (start: number): Cut => {
    const cutAfter = start > 0 ? lastNode(entries[start - 1]) : undefined
    let kept = 0
    for (let i = start; i < n; i++) kept += entries[i].tokens
    return { tokens: kept, outside: candidates?.outside(cutAfter) ?? 0, ...(cutAfter !== undefined && { cutAfter }) }
  }
  const at = (start: number) => {
    const cut = candidates ? cutAt(start) : { tokens: tokens(f.given.map((m) => m.text).join("\n")), outside: 0 }
    const request = assemble(candidates ? narratorMessages(entries.slice(start)) : f.given, cut)
    return { start, cut, request, input: inputComposition(request) }
  }
  const player =
    n - resolveDeterministicWindow(entries, { ceiling: budget.player, stride: budget.stride }).entries.length
  const limit = budget.model.context === null ? null : budget.model.context - (budget.model.output ?? 0)
  let now = at(player)
  let wire: TranscriptEntry[] | undefined
  while (limit !== null && inputTotal(now.input) > limit && now.start < n) {
    wire ??= entries.map((e) => ({ ...e, tokens: wireCost(e, !!f.reasoningBack) }))
    const room = Math.max(0, limit - (inputTotal(now.input) - now.input.history))
    const next = n - resolveDeterministicWindow(wire, { ceiling: room, stride: budget.stride }).entries.length
    if (next <= now.start) break
    now = at(next)
  }
  const total = inputTotal(now.input)
  const binds = now.start > player ? "model" : now.start > 0 ? "player" : "none"
  const window: WindowView = {
    budget,
    cut: { ...now.cut, binds },
    fit:
      limit === null ? { room: null, over: 0 } : { room: Math.max(0, limit - total), over: Math.max(0, total - limit) },
    reading: f.reading,
  }
  return { request: now.request, reading: { window, input: now.input } }
}

interface Prepare {
  /** The materials; their `history` goes as given when there are no candidates (a caller outside any story). */
  readonly materials: NarrateDocumentInput
  readonly candidates?: Candidates | undefined
  /** The budget, the candidates' own unless the call names one (its bound model's output cap). */
  readonly budget?: WindowBudget | undefined
}
const fitOf = (o: Prepare, reading: WindowView["reading"], budget: WindowBudget): Fit => ({
  candidates: o.candidates,
  given: o.materials.history,
  budget,
  reading,
  reasoningBack: o.materials.wire.reasoningBack,
})
/** No budget at all: nothing declared, nothing cut. */
const NONE = windowBudget()

/** A narrate request as a call hands it to its provider, or the baseline a path's window is read over (`baseline`).
 *  With `continuation`, the prose a cut-off reply already wrote goes out last as the assistant's own, read as the
 *  tail: it is never cut, whatever the history gives way to. */
export const prepareNarrate = (
  o: Prepare & { readonly continuation?: string; readonly reading?: WindowView["reading"] },
): Prepared<NarrateDocument> =>
  fit(fitOf(o, o.reading ?? "request", o.budget ?? o.candidates?.budget ?? NONE), (history) => {
    const { prefill: _prefill, ...doc } = assembleNarrate({ ...o.materials, history })
    if (o.continuation === undefined) return doc
    const text = o.continuation
    return {
      ...doc,
      messages: [...doc.messages, { role: "assistant", content: text }],
      traces: [
        ...doc.traces,
        {
          index: doc.messages.length,
          zone: "tail",
          subzone: "continuation",
          role: "assistant",
          wiredRole: "assistant",
          contentKind: "text",
          chars: text.length,
          spans: [],
        },
      ],
    }
  })

/** A narrate request as a preview shows it, compiled for the wire (prompt.ts `compileNarrate`), with the rows
 *  `omitted` adds for the cut it lands on. */
export const prepareCompiled = (
  o: Prepare & { readonly materials: NarratePromptInput; readonly omitted?: (cut: Cut) => readonly OmittedItem[] },
): Prepared<CompiledPrompt> =>
  fit(fitOf(o, "request", o.budget ?? o.candidates?.budget ?? NONE), (history, cut) =>
    compileNarrate({
      ...o.materials,
      history,
      extraOmitted: [...(o.materials.extraOmitted ?? []), ...(o.omitted?.(cut) ?? [])],
    }),
  )
