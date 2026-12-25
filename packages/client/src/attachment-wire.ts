// On-demand attachment body reads, single-attachment removal, and SQLite storage management APIs.
import type { StorageReclaimPayload } from "@effect-tavern/runtime/src/api.ts"
import type { NodeId, ObjectId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { responseError } from "./response.ts"
import { req } from "./route.ts"

export const storyAttachment = async (id: StoryId, hash: ObjectId, signal?: AbortSignal): Promise<string> => {
  const r = await fetch(`/api/stories/${id}/attachments/${hash}`, signal && { signal })
  if (!r.ok) throw await responseError(r)
  return r.text()
}

export const chatAttachment = async (id: StoryId, hash: ObjectId, signal?: AbortSignal): Promise<string> => {
  const r = await fetch(`/api/chats/${id}/attachments/${hash}`, signal && { signal })
  if (!r.ok) throw await responseError(r)
  return r.text()
}

export const removeStoryAttachment = (id: StoryId, node: NodeId, hash: ObjectId) =>
  req("DELETE /stories/:id/nodes/:node/attachments/:hash", { params: { id, node, hash } })

export const removeChatAttachment = (id: StoryId, node: NodeId, hash: ObjectId) =>
  req("DELETE /chats/:id/nodes/:node/attachments/:hash", { params: { id, node, hash } })

export const fetchStorageStats = () => req("GET /storage")
export const reclaimStorage = (payload: StorageReclaimPayload = {}) => req("POST /storage/reclaim", { payload })
