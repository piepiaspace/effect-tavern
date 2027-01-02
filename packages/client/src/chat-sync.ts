// Incremental end-of-turn row/revision sync and timeline projection helpers for `chat-state.ts`.
import type { ChatIncidentGrant, ChatSettings, ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type {
  ChatFailure,
  ChatFrame,
  ChatInherited,
  ChatQuestion,
  ChatRunView,
  ChatTimeline,
} from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { RunId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { Revision } from "@effect-tavern/runtime/src/revision.ts"
import type { ChatRow } from "./chat-wire.ts"

export type ChatSyncedFrame = Extract<ChatFrame, { kind: "synced" }>

export interface Ask {
  readonly ask: string
  readonly runId: RunId
  readonly question: ChatQuestion
}
/** The run in flight as followed here: its id once named, its turn so far, its open questions. */
export interface Live {
  readonly runId: RunId | null
  readonly view: ChatRunView
  readonly asks: readonly Ask[]
}

export interface Held {
  readonly id: StoryId
  readonly log: L.Log<ChatTurn>
  readonly revision: Revision | null
  readonly settings: ChatSettings
  /** What naming nothing runs on: read with the timeline (none yet on a conversation its first line just opened). */
  readonly inherited: ChatInherited | null
  readonly grant?: ChatIncidentGrant
}

export const failureOf = (e: unknown): ChatFailure => {
  const { code, conflicts } = (e as Partial<ChatFailure> | null) ?? {}
  return {
    message: e instanceof Error ? e.message : String(e),
    ...(typeof code === "string" && { code }),
    ...(conflicts && { conflicts }),
  }
}

export const fromTimeline = (id: StoryId, tl: ChatTimeline): Held => ({
  id,
  log: L.of({ nodes: tl.nodes, head: tl.head, next: tl.next }),
  revision: tl.revision,
  settings: tl.settings,
  inherited: tl.inherited,
  ...(tl.grant && { grant: tl.grant }),
})

export const resumableLive = (tl: ChatTimeline): Live | null => {
  const asks = tl.resumable ?? []
  if (!asks.length) return null
  const turn = tl.nodes.find((n) => n.id === asks[0].node) ?? tl.nodes.find((n) => n.status === "suspended") ?? null
  return {
    runId: asks[0].runId,
    view: { turn },
    asks: asks.map(({ ask, runId, question }) => ({ ask, runId, question })),
  }
}

/** Inserts or replaces `next` in `updated desc, id desc` order (matching `GET /chats`). */
export const upsertChatRowIn = (rows: readonly ChatRow[], next: ChatRow): readonly ChatRow[] => {
  const rest = rows.filter((r) => r.id !== next.id)
  const idx = rest.findIndex((r) => r.updated < next.updated || (r.updated === next.updated && r.id < next.id))
  return idx === -1 ? [...rest, next] : [...rest.slice(0, idx), next, ...rest.slice(idx)]
}

/** Tracks per-stream sync eligibility so `chat-state.ts` patches in place on normal completion and falls back on anomalies. */
export const createChatSyncTracker = () => {
  let synced: ChatSyncedFrame | undefined
  let sawError = false
  let applyFailed = false
  let attachGap = false
  return {
    observe: (frame: ChatFrame) => {
      if (frame.kind === "error") sawError = true
      if (frame.kind === "synced") synced = frame
    },
    markError: () => void (sawError = true),
    onApplyFailed: () => void (applyFailed = true),
    onAttachGap: () => void (attachGap = true),
    eligible: (ended: boolean, h: Held | null): ChatSyncedFrame | undefined =>
      ended &&
      h !== null &&
      !sawError &&
      !applyFailed &&
      !attachGap &&
      synced !== undefined &&
      synced.chat.id === h.id &&
      h.revision === synced.revision &&
      !synced.chat.busy
        ? synced
        : undefined,
  }
}
export type ChatSyncTracker = ReturnType<typeof createChatSyncTracker>
