// The texts sent with a line, whose bodies the server keeps apart from it (runtime attachment-cas.ts): the whole of one
// of the open story's or conversation's, read by its hash when it is opened.
import type { ObjectId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { registry } from "./atom.ts"
import { held } from "./chat-state.ts"
import { blob } from "./chat-wire.ts"
import { stories } from "./library.ts"
import { responseError } from "./response.ts"

export type LoadText = (hash: ObjectId) => Promise<string>

const storyBlob = async (id: StoryId, hash: ObjectId): Promise<string> => {
  const r = await fetch(`/api/stories/${id}/blobs/${hash}`)
  if (!r.ok) throw await responseError(r)
  return r.text()
}
export const storyText: LoadText = async (hash) => storyBlob(registry.get(stories)!.current!, hash)
export const chatText: LoadText = async (hash) => blob(registry.get(held)!.id, hash)
