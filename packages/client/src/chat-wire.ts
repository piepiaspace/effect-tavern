// JSON calls use TavernApi. Only the three event streams and the raw tool output live outside that contract.
import type { ChatPatchPayload, ChatTitlePayload } from "@effect-tavern/runtime/src/api-chats.ts"
import type { ChatFrame, ChatOpen, ChatWireAnswer, ChatWireCommand } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { NodeId, ObjectId, RunId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { readTurnEvents } from "@effect-tavern/runtime/src/sse-stream.ts"
import { responseError, streamLost } from "./response.ts"
import { req } from "./route.ts"

export type { ChatRow } from "@effect-tavern/runtime/src/library.ts"
export type ChatChange = ChatPatchPayload

export const listChats = () => req("GET /chats")
export const searchChats = (q: string) => req("GET /chats/search", { query: { q } })
export const readChat = (id: StoryId, signal?: AbortSignal) =>
  req("GET /chats/:id", { params: { id }, ...(signal && { signal }) })
export const patchChat = (id: StoryId, payload: ChatChange) => req("PATCH /chats/:id", { params: { id }, payload })
export const titleChat = (id: StoryId, payload: ChatTitlePayload) =>
  req("POST /chats/:id/title", { params: { id }, payload })
export const deleteChats = (ids: readonly StoryId[]) => req("DELETE /chats", { payload: { ids } })
export const stop = (id: StoryId, runId?: RunId) =>
  req("POST /chats/:id/stop", { params: { id }, payload: runId === undefined ? {} : { runId } })
export const answer = (id: StoryId, payload: ChatWireAnswer) =>
  req("POST /chats/:id/answers", { params: { id }, payload })
export const calls = (id: StoryId, node: NodeId, signal?: AbortSignal) =>
  req("GET /chats/:id/nodes/:node/calls", { params: { id, node }, ...(signal && { signal }) })
export const incident = async (id: StoryId, node: NodeId): Promise<StoryId> =>
  (await req("POST /stories/:id/nodes/:node/incident", { params: { id, node } })).chat.id
export const chatIncident = async (id: StoryId, node: NodeId): Promise<StoryId> =>
  (await req("POST /chats/:id/nodes/:node/incident", { params: { id, node } })).chat.id

type Emit = (frame: ChatFrame) => void

/** Every browser reader can answer `ask_user` questions, including one reattaching after a reload. */
const frames = async (
  path: string,
  payload: ChatOpen | ChatWireCommand | ChatWireAnswer | undefined,
  emit: Emit,
  signal?: AbortSignal,
): Promise<boolean> => {
  const response = await fetch(`/api/chats${path}?answers=1`, {
    ...(payload && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
    ...(signal && { signal }),
  })
  if (response.status === 204) return true
  if (!response.ok) throw await responseError(response)
  if (!response.body) throw streamLost()
  return readTurnEvents<ChatFrame>(response.body, emit, signal)
}

export const openChat = (body: ChatOpen, emit: Emit, signal?: AbortSignal) => frames("", body, emit, signal)
export const command = (id: StoryId, cmd: ChatWireCommand, emit: Emit, signal?: AbortSignal) =>
  frames(`/${id}/commands`, cmd, emit, signal)
export const attach = (id: StoryId, emit: Emit, signal?: AbortSignal) => frames(`/${id}/run`, undefined, emit, signal)
export const resume = (id: StoryId, payload: ChatWireAnswer, emit: Emit, signal?: AbortSignal) =>
  frames(`/${id}/resume`, payload, emit, signal)
export const blob = async (id: StoryId, hash: ObjectId, signal?: AbortSignal): Promise<string> => {
  const r = await fetch(`/api/chats/${id}/blobs/${hash}`, signal && { signal })
  if (!r.ok) throw await responseError(r)
  return r.text()
}

export const readReceipt = (id: string, signal: AbortSignal) => req("GET /receipts/:id", { params: { id }, signal })
export const readDraft = (id: string) => req("GET /drafts/:id", { params: { id } })
export const applyDraft = (id: string) => req("POST /drafts/:id/open", { params: { id } })
