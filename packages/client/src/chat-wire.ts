// Free chat's seam to the server (#352): every call a conversation makes, here and nowhere else, so the route table the
// server owns joins the client in one file. The listing (`GET /chats`, searched with `?q=`), a conversation opened by
// its first line (`POST /chats`, its stream from the first frame: `created`, `run`, the turn's events), read whole
// (`GET /chats/:id`), its own metadata and Run settings (`PATCH`), deleted alone or many at once; a command on it and
// the run it starts (`POST /chats/:id/commands`), a late reader's attach (`GET /chats/:id/run`, nothing when idle), the
// stop, the answer to a question a run asked, a kept-apart output by its hash, a node's calls as the Inspector reads
// them, and a story's failed node opened as a conversation bound to it (the incident route). A stream's frames are the
// runtime's `ChatFrame`s (chat-protocol.ts), read as they come.
import type { ChatInput, ChatSettings, ChatSettingsPatch } from "@effect-tavern/runtime/src/chat.ts"
import type {
  ChatAnswer,
  ChatFrame,
  ChatOpen,
  ChatStopped,
  ChatTimeline,
  ChatWireCommand,
} from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { NodeId, ObjectId, RunId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Hit, StoredChat } from "@effect-tavern/runtime/src/library.ts"
import type { Revision } from "@effect-tavern/runtime/src/revision.ts"
import type { ChatCall } from "@effect-tavern/runtime/src/session.ts"
import { readTurnEvents } from "@effect-tavern/runtime/src/sse-stream.ts"
import { t } from "./i18n.ts"
import { responseError, responseValue } from "./response.ts"

/** A conversation as the listing names it: its row, and whether a run is on it now. */
export interface ChatRow extends StoredChat {
  readonly busy: boolean
}
/** What a metadata write answers: the row as it stands, and the revision the conversation is at. */
export interface ChatPatched {
  readonly chat: ChatRow
  readonly revision: Revision
}
/** A conversation's own metadata, one change: a name (null: none), a star, its settings a setting at a time, decided on
 *  the revision the panel last read when it carries one. */
export interface ChatChange {
  readonly title?: string | null
  readonly starred?: boolean
  readonly settings?: ChatSettingsPatch
  readonly expectedRevision?: Revision
}

const base = "/api/chats"
const json = (method: string, payload: unknown, signal?: AbortSignal): RequestInit => ({
  method,
  body: JSON.stringify(payload),
  headers: { "content-type": "application/json" },
  ...(signal && { signal }),
})
const at = (id: StoryId, rest = "") => `${base}/${id}${rest}`

/** Reads a stream of frames to its end: true once the server says the stream is over, false when it was closed here.
 *  A refusal before the stream opened throws the server's reason; 204 is a stream with nothing in it. */
const frames = async (
  response: Response,
  emit: (frame: ChatFrame) => void,
  signal?: AbortSignal,
): Promise<boolean> => {
  if (response.status === 204) return true
  if (!response.ok) throw await responseError(response)
  if (!response.body) throw new Error(t("common.actionFailed"))
  return readTurnEvents<ChatFrame>(response.body, emit, signal)
}

export const listChats = async (): Promise<ChatRow[]> => responseValue<ChatRow[]>(await fetch(base))
/** The conversations whose turns hold `q`, a hit each (the stories' search, over chats). */
export const searchChats = async (q: string): Promise<Hit[]> =>
  responseValue<Hit[]>(await fetch(`${base}?q=${encodeURIComponent(q)}`))
/** A conversation opened by its first line, on the settings chosen before it; `requestId` makes a retry the same one. */
export const openChat = async (
  body: { input: ChatInput; settings?: ChatSettings; requestId: string },
  emit: (frame: ChatFrame) => void,
  signal?: AbortSignal,
): Promise<boolean> => frames(await fetch(base, json("POST", body satisfies ChatOpen, signal)), emit, signal)
export const readChat = async (id: StoryId, signal?: AbortSignal): Promise<ChatTimeline> =>
  responseValue<ChatTimeline>(await fetch(at(id), signal && { signal }))
export const patchChat = async (id: StoryId, change: ChatChange): Promise<ChatPatched> =>
  responseValue<ChatPatched>(await fetch(at(id), json("PATCH", change)))
export const deleteChats = async (ids: readonly StoryId[]): Promise<void> => {
  const r = await fetch(`${base}/delete`, json("POST", { ids }))
  if (!r.ok) throw await responseError(r)
}
/** A command on the conversation; a run it starts answers as frames until it ends. */
export const command = async (
  id: StoryId,
  cmd: ChatWireCommand,
  emit: (frame: ChatFrame) => void,
  signal?: AbortSignal,
): Promise<boolean> => frames(await fetch(at(id, "/commands"), json("POST", cmd, signal)), emit, signal)
/** The run in flight, if any: its snapshot with the questions open, then its live frames. */
export const attach = async (id: StoryId, emit: (frame: ChatFrame) => void, signal?: AbortSignal): Promise<boolean> =>
  frames(await fetch(at(id, "/run"), signal && { signal }), emit, signal)
export const stop = async (id: StoryId, runId?: RunId): Promise<ChatStopped> =>
  responseValue<ChatStopped>(await fetch(at(id, "/stop"), json("POST", runId === undefined ? {} : { runId })))
export const answer = async (id: StoryId, a: ChatAnswer): Promise<void> => {
  const r = await fetch(at(id, "/answers"), json("POST", a))
  if (!r.ok) throw await responseError(r)
}
/** A tool's output kept apart, whole, as text. */
export const blob = async (id: StoryId, hash: ObjectId, signal?: AbortSignal): Promise<string> => {
  const r = await fetch(at(id, `/blobs/${hash}`), signal && { signal })
  if (!r.ok) throw await responseError(r)
  return r.text()
}
/** The model requests a node made, one per step, as sent and answered (none once the call log let them go). */
export const calls = async (id: StoryId, node: NodeId, signal?: AbortSignal): Promise<ChatCall[]> =>
  responseValue<ChatCall[]>(await fetch(at(id, `/nodes/${node}/calls`), signal && { signal }))
/** A story's failed node, its evidence frozen into a conversation bound to it: that conversation's id. */
export const incident = async (story: StoryId, node: NodeId): Promise<StoryId> =>
  (
    await responseValue<{ conversation: StoryId }>(
      await fetch(`/api/stories/${story}/nodes/${node}/incident`, { method: "POST" }),
    )
  ).conversation
