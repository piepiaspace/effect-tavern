import { Option, type Schema } from "effect"
import type { NodeId } from "../ids.ts"
import type { StandingPlan } from "../plan.ts"
import type { SourceView } from "../projection.ts"
import type { Revision } from "../revision.ts"
import type { LogicTrigger, WireCommand } from "../session-command.ts"
import type { Phase } from "../session.ts"
import type { PostStageId, ProseStatus } from "../stage-state.ts"
import type { FieldMeta, JsonPatchOp } from "../state.ts"
import type { ViewSurface } from "./schema.ts"
// The bridge between a view and its host, v2 (#348 §3.5): what a view reads is the committed line and the run in
// flight, two things apart (`turn` ⊥ `draft`); what it does is the story's own command algebra (session-command.ts),
// each write naming the revision the view painted from.

export interface ResolvedMediaItem {
  readonly id: string
  readonly src?: string
  readonly label: string
  readonly aspect?: string
  readonly focus?: readonly [number, number]
}

/** A turn as it stands committed on the line. A node a run wrote pending (before its first model call) is not one: it
 *  is the draft's (`InFlightDraftView.nodeId`) until its prose settles, and the line ends at its parent meanwhile. */
export interface CommittedTurnView<TTheaters = Readonly<Record<string, unknown>>> {
  readonly id: number
  readonly parentId: number | null
  /** Its floor: its place on the line counted from the root, the first turn 1. */
  readonly number: number
  /** Its versions: the committed turns under its parent, oldest first, itself among them. A `checkout` of one moves
   *  the line to that version's newest leaf. */
  readonly siblings: readonly number[]
  readonly heading?: string
  readonly input: { readonly text: string; readonly note?: string }
  readonly prose: string
  /** How its prose stands; never "pending". */
  readonly proseStatus: Exclude<ProseStatus, "pending">
  readonly theaters: TTheaters
  /** What it told of the world in its creator's words, in order: its act's narrative, the facts its command set down,
   *  each later act's narrative. */
  readonly told: readonly string[]
  readonly events: readonly string[]
  /** Its facts by source, in the order its state folds them (pre, record, then each amendment: an act, a setField, a
   *  migrated one), writes to hidden fields left out. */
  readonly sources: readonly SourceView[]
  /** The pictures its theaters and media companions placed in its prose, in order, each after the paragraph it names:
   *  what a view drawing the passage draws where the reader does. */
  readonly illustrations: readonly TurnIllustration[]
  /** The sounds its media companions made for it, in order. */
  readonly audio: readonly TurnAudio[]
  /** The story ends here: by its passage's end, or by the card's over rule. */
  readonly over?: "passage" | "rule"
}

/** Something a media companion made for a turn: its place there (`itemId`, the same when it is made again), the role
 *  that made it, and its bytes by their hash. `src` is the page's address of it, absent where the host serves none. */
interface MadeForTurn {
  readonly itemId: string
  readonly agent: string
  readonly hash: string
  readonly label: string
  readonly src?: string
}
/** A picture in a turn's prose, after paragraph `afterParagraph` (1 the first; paragraphs are the reader's blocks,
 *  runtime blocks.ts): a catalog item a theater picked, resolved for the page, or one a media companion made. */
export type TurnIllustration =
  | (ResolvedMediaItem & { readonly kind: "catalog"; readonly catalog: string; readonly afterParagraph: number })
  | (MadeForTurn & { readonly kind: "generated"; readonly afterParagraph: number; readonly aspect?: string })
export type TurnAudio = MadeForTurn

/** The run in flight that writes a turn, never on the line: where its turn will stand and what it has so far. */
export interface InFlightDraftView<TState = unknown> {
  readonly runId: string
  /** The node its turn goes under, and the floor it will be: a turn written again under an old parent (a swipe, a
   *  reword, an edit of an earlier turn) is that parent's child and has that floor. */
  readonly parentId: number | null
  readonly targetNumber: number
  readonly phase: Phase
  readonly input: { readonly text: string; readonly note?: string }
  /** The prose so far. */
  readonly text: string
  /** Its node once written pending, its action's verdict in it, before any model is asked; null until then. */
  readonly nodeId: number | null
  /** That node's state, its action's verdict in it, and what the card's code derives from it: where the story will
   *  stand once the prose settles. Null until it is written; the snapshot's own `state` stays the settled turn's. */
  readonly state: TState | null
  readonly derived: Readonly<Record<string, unknown>> | null
  /** What that node's own facts emitted and told so far (the verdict before the prose); empty until it is written. */
  readonly events: readonly string[]
  readonly told: readonly string[]
}

export interface FrontendStatus {
  readonly phase: Phase | "idle"
  readonly busy: boolean
  readonly streaming: boolean
  /** The run in flight, opaque to the view and null when idle: `tavern.stop()` names it, and the host stops nothing
   *  else (a stop that reaches it after that run ended does nothing). */
  readonly runId: string | null
  /** The plan the story runs (plan.ts): the run's, frozen, once a turn in flight has one; else the plan a line sent at
   *  the head would run now, as the story's view carries it. Absent where no story stands behind the view. */
  readonly plan?: StandingPlan
}

export interface FrontendSnapshot<
  TState = unknown,
  TDerived = Readonly<Record<string, unknown>>,
  TTheaters = Readonly<Record<string, unknown>>,
> {
  readonly view: {
    readonly id: string
    readonly surface: ViewSurface
    readonly latest: boolean
    readonly interactive: boolean
  }
  /** The story's revision this was painted from (revision.ts); every write the view sends names it by itself. */
  readonly revision: Revision
  readonly status: FrontendStatus
  /** `turn`'s state, what its code derives from it, each field's metadata; the card's starting state on an empty
   *  story. */
  readonly state: TState
  readonly derived: TDerived
  readonly meta: Readonly<Record<string, FieldMeta>>
  /** The single theater the view consumes, on `turn`. */
  readonly value?: unknown
  /** The turn the view stands on: the head of the committed line for a view at the head (none on an empty story),
   *  its own turn for an inline view of an earlier one. */
  readonly turn: CommittedTurnView<TTheaters> | null
  /** The run in flight writing the next turn; none for a view of an earlier turn. */
  readonly draft: InFlightDraftView<TState> | null
  /** The line up to `turn`, oldest first, for a view that declares `history`: the window it declared in its first
   *  snapshot (and on a resync), kept by `history:delta` from then on, reaching further back by `tavern.earlier`. */
  readonly history?: readonly CommittedTurnView<TTheaters>[]
  readonly names: Readonly<Record<string, string>>
  readonly media: {
    readonly portraits: Readonly<Record<string, ResolvedMediaItem>>
    readonly bgm?: ResolvedMediaItem
    readonly catalogs: Readonly<Record<string, Readonly<Record<string, ResolvedMediaItem>>>>
  }
  readonly composer: { readonly text: string; readonly note: string }
  readonly theme: { readonly scheme: "light" | "dark" }
}

/** What changed on a view's history since the revision it holds (`from`): the entries it holds that are still on the
 *  line stand, `amended` replacing any whose content moved; the rest of what it holds is `dropped`; `added` follows
 *  the last one standing, oldest first; the head is the snapshot's `turn` it comes with. A view whose history is not
 *  at `from` asks for a resync (history.ts `foldHistory`). Shaped for a surface that keeps one DOM per turn across
 *  turns: it touches the turns named and nothing else. */
export interface HistoryDelta<TTheaters = Readonly<Record<string, unknown>>> {
  readonly from: Revision
  readonly to: Revision
  readonly dropped: readonly number[]
  readonly amended: readonly CommittedTurnView<TTheaters>[]
  readonly added: readonly CommittedTurnView<TTheaters>[]
}

/** What `previewAct` answers: the act run through the card's code on a state, nothing written and no seed drawn from
 *  any node. */
export interface PreviewActResult<TState = unknown> {
  readonly state: TState
  readonly derived: Readonly<Record<string, unknown>>
  readonly patches: readonly JsonPatchOp[]
  readonly events: readonly string[]
  readonly narrative?: readonly string[]
  /** The seed it ran under. */
  readonly seed: number
}

export type SnapshotReason = "init" | "update" | "checkout" | "resync"

export type HostToGuestMessage =
  /** What one frame changed, in order: the view is at its end before any of its events is told, and its subscribers
   *  are called once. A frame that changed one thing sends that alone. */
  | { readonly kind: "batch"; readonly messages: readonly FrameMessage[] }
  | FrameMessage
  | {
      readonly kind: "ack"
      readonly reqId: number
      readonly ok: true
      /** A read's answer (`previewAct`, `earlier`); commands flush their snapshot before ack. */
      readonly value?: unknown
    }
  | {
      readonly kind: "ack"
      readonly reqId: number
      readonly ok: false
      readonly error: string
      /** The refusal's code (`stale-revision`, `busy`, `rejected`, …) and, stale, the revision the story is at now:
       *  the host pushes the snapshot of it. */
      readonly code?: string
      readonly revision?: Revision
    }

/** One thing a frame changed. */
export type FrameMessage =
  | {
      readonly kind: "snapshot"
      /** `init`, `checkout` and `resync` carry the view's history afresh (its window, in `snapshot.history`); an
       *  `update` carries none there, only what changed on it since the revision the view holds (`history`), folded in
       *  before the view is told, so it never sees a turn and a history from two revisions. */
      readonly reason: SnapshotReason
      readonly snapshot: FrontendSnapshot
      readonly history?: HistoryDelta
    }
  /** The run in flight opened, moved on, wrote its node, or ended (null). */
  | { readonly kind: "draft"; readonly draft: InFlightDraftView | null }
  | { readonly kind: "draft:delta"; readonly runId: string; readonly delta: string; readonly reset?: true }
  | { readonly kind: "status:change"; readonly status: FrontendStatus }
  | {
      readonly kind: "state:patch"
      readonly patches: readonly JsonPatchOp[]
      readonly before: unknown
      readonly after: unknown
      readonly derived: Readonly<Record<string, unknown>>
      readonly meta: Readonly<Record<string, FieldMeta>>
      readonly events: readonly string[]
    }
  | { readonly kind: "theater:update"; readonly theaterId: string; readonly value: unknown }
  | { readonly kind: "theme:change"; readonly scheme: "light" | "dark" }
  | { readonly kind: "composer:change"; readonly text: string; readonly note: string }

export type FrontendRpcCall =
  /** One of the story's commands, as any caller sends it (session-command.ts `WireCommand`: a node left out is the
   *  head), naming the revision it was decided on. */
  | { readonly method: "command"; readonly command: WireCommand }
  /** `card.logic.act` on `state` (the view's turn's, the card's starting state on an empty story): nothing is
   *  written, no seed is drawn from any node. `seed` unsaid is the one the act would draw if it were done now: the next
   *  act on the head, or on an empty story the first turn's action. */
  | {
      readonly method: "previewAct"
      readonly action: LogicTrigger
      readonly state?: Schema.Json
      readonly seed?: number
    }
  /** The `count` turns before `before` on the line, oldest first: history further back than the view holds. */
  | { readonly method: "earlier"; readonly before: NodeId; readonly count: number }

export type FrontendDiagnostic =
  | {
      readonly kind: "runtime-error"
      readonly viewId: string
      readonly message: string
      readonly line?: number
      readonly column?: number
      readonly stack?: string
    }
  | {
      readonly kind: "console"
      readonly viewId: string
      readonly level: "log" | "warn" | "error"
      readonly text: string
    }
  | {
      readonly kind: "contract-warn"
      readonly viewId: string
      readonly code: string
      readonly message: string
    }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v)
const isNodeId = (v: unknown): v is NodeId => isInt(v) && v >= 0
const POST_STAGES: readonly unknown[] = ["polish", "record", "theater", "passage"] satisfies readonly PostStageId[]
const isPostStage = (v: unknown): v is PostStageId => POST_STAGES.includes(v)

/** A guest's word to the run in flight, beside the RPC queue: never queued behind an `rpc` in flight, and for the run
 *  it names alone. `stop` is the player's Stop; `skipStage` declines one post stage of the run, on `nodeId` or, unsaid,
 *  on the node the run is on (the native reader's skip key). */
export type FrontendControlSignal =
  | { readonly action: "stop"; readonly runId: string }
  | {
      readonly action: "skipStage"
      readonly runId: string
      readonly stage: PostStageId
      readonly nodeId?: NodeId
    }

export type GuestToHostMessage =
  | { readonly kind: "ready" }
  /** The view's history is not at the revision a delta was from: the host sends its window afresh. */
  | { readonly kind: "resync" }
  | { readonly kind: "control"; readonly signal: FrontendControlSignal }
  | { readonly kind: "fill"; readonly text?: string; readonly note?: string }
  | { readonly kind: "lightbox"; readonly catalog: string; readonly item: string }
  | { readonly kind: "rpc"; readonly reqId: number; readonly call: FrontendRpcCall }
  | { readonly kind: "diagnostic"; readonly diagnostic: FrontendDiagnostic }

const isJson = (v: unknown): v is Schema.Json => v !== undefined && typeof v !== "function" && typeof v !== "symbol"

/** A command is read to its kind here and decoded whole where it runs (the server's `decodeCommand`). */
const decodeRpcCall = (raw: unknown): FrontendRpcCall | undefined => {
  if (!isRecord(raw)) return undefined
  if (raw.method === "command") {
    const c = raw.command
    if (!isRecord(c) || typeof c.kind !== "string") return undefined
    return { method: "command", command: c as WireCommand }
  }
  if (raw.method === "previewAct") {
    const a = raw.action
    if (!isRecord(a) || typeof a.type !== "string") return undefined
    if (a.payload !== undefined && !isJson(a.payload)) return undefined
    if (raw.state !== undefined && !isJson(raw.state)) return undefined
    if (raw.seed !== undefined && !isInt(raw.seed)) return undefined
    return {
      method: "previewAct",
      action: { type: a.type, ...(a.payload !== undefined && { payload: a.payload }) },
      ...(raw.state !== undefined && { state: raw.state }),
      ...(raw.seed !== undefined && { seed: raw.seed }),
    }
  }
  if (raw.method === "earlier") {
    if (!isNodeId(raw.before) || !isInt(raw.count) || raw.count < 1) return undefined
    return { method: "earlier", before: raw.before, count: raw.count }
  }
  return undefined
}

const decodeDiagnostic = (raw: unknown): FrontendDiagnostic | undefined => {
  if (!isRecord(raw) || typeof raw.viewId !== "string") return undefined
  if (raw.kind === "runtime-error") {
    if (typeof raw.message !== "string") return undefined
    if (raw.line !== undefined && !isInt(raw.line)) return undefined
    if (raw.column !== undefined && !isInt(raw.column)) return undefined
    if (raw.stack !== undefined && typeof raw.stack !== "string") return undefined
    return {
      kind: "runtime-error",
      viewId: raw.viewId,
      message: raw.message,
      ...(raw.line !== undefined ? { line: raw.line } : {}),
      ...(raw.column !== undefined ? { column: raw.column } : {}),
      ...(raw.stack !== undefined ? { stack: raw.stack } : {}),
    }
  }
  if (raw.kind === "console") {
    if ((raw.level !== "log" && raw.level !== "warn" && raw.level !== "error") || typeof raw.text !== "string") {
      return undefined
    }
    return { kind: "console", viewId: raw.viewId, level: raw.level, text: raw.text }
  }
  if (raw.kind === "contract-warn") {
    if (typeof raw.code !== "string" || typeof raw.message !== "string") return undefined
    return { kind: "contract-warn", viewId: raw.viewId, code: raw.code, message: raw.message }
  }
  return undefined
}

/** Browser-safe guest message validator (keeps `runtime/src/ids.ts` type-only in client bundles). */
export const decodeGuestMessage = (raw: unknown): Option.Option<GuestToHostMessage> => {
  if (!isRecord(raw)) return Option.none()
  if (raw.kind === "ready") return Option.some({ kind: "ready" })
  if (raw.kind === "resync") return Option.some({ kind: "resync" })
  if (raw.kind === "control") {
    const signal = raw.signal
    if (!isRecord(signal) || typeof signal.runId !== "string") return Option.none()
    if (signal.action === "stop")
      return Option.some({ kind: "control", signal: { action: "stop", runId: signal.runId } })
    if (signal.action !== "skipStage" || !isPostStage(signal.stage)) return Option.none()
    if (signal.nodeId !== undefined && !isNodeId(signal.nodeId)) return Option.none()
    return Option.some({
      kind: "control",
      signal: {
        action: "skipStage",
        runId: signal.runId,
        stage: signal.stage,
        ...(signal.nodeId !== undefined ? { nodeId: signal.nodeId } : {}),
      },
    })
  }
  if (raw.kind === "fill") {
    if (raw.text !== undefined && typeof raw.text !== "string") return Option.none()
    if (raw.note !== undefined && typeof raw.note !== "string") return Option.none()
    return Option.some({
      kind: "fill",
      ...(raw.text !== undefined ? { text: raw.text } : {}),
      ...(raw.note !== undefined ? { note: raw.note } : {}),
    })
  }
  if (raw.kind === "lightbox") {
    return typeof raw.catalog === "string" && typeof raw.item === "string"
      ? Option.some({ kind: "lightbox", catalog: raw.catalog, item: raw.item })
      : Option.none()
  }
  if (raw.kind === "rpc") {
    if (!isInt(raw.reqId)) return Option.none()
    const call = decodeRpcCall(raw.call)
    return call ? Option.some({ kind: "rpc", reqId: raw.reqId, call }) : Option.none()
  }
  if (raw.kind === "diagnostic") {
    const diagnostic = decodeDiagnostic(raw.diagnostic)
    return diagnostic ? Option.some({ kind: "diagnostic", diagnostic }) : Option.none()
  }
  return Option.none()
}
