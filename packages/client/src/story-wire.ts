import { latest } from "solid-js"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { StageNotebook } from "@effect-tavern/runtime/src/journal.ts"
import type { Listing } from "@effect-tavern/runtime/src/library.ts"
import type { Action } from "@effect-tavern/runtime/src/session.ts"
import { readTurnEvents, type TurnStreamEvent } from "@effect-tavern/runtime/src/sse-stream.ts"
import { t } from "./i18n.ts"
import { responseError, responseValue } from "./response.ts"
import { log, registry, stories, updateTimeline } from "./store.ts"

export const callStory = (
  url: string,
  init: RequestInit = {},
  id = registry.get(stories)?.current,
): Promise<Response> => {
  if (id == null) return fetch(url, init)
  const headers = new Headers(init.headers)
  headers.set("x-tavern-story", String(id))
  return fetch(url, { ...init, headers })
}

/** A listing read or answered by a write keeps the client's own `current`: to a request that names no story (a tab on
 *  a card's page) the server names its newest, and which story the client is on is its tabs' (tabs.ts). The first
 *  listing, at boot, is taken as given. */
export const acceptListing = (l: Listing): void =>
  registry.update(stories, (prev) => (prev ? { ...l, current: prev.current } : l))
export const fetchStories = async (): Promise<void> =>
  acceptListing(await responseValue(await callStory("/api/stories")))
export const postAction = (action: Action, story?: StoryId, signal?: AbortSignal): Promise<Response> =>
  callStory("/api", { method: "POST", body: JSON.stringify(action), signal }, story)

/** `body` as it comes, with `broke()` called when a read of it fails: the transport's failure, told apart from the
 *  decoder's over the bytes it did deliver. */
const watched = (body: ReadableStream<Uint8Array>, broke: () => void): ReadableStream<Uint8Array> => {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      const chunk = await reader.read().catch((e: unknown) => {
        broke()
        throw e
      })
      if (chunk.done) c.close()
      else c.enqueue(chunk.value)
    },
    cancel: (why) => reader.cancel(why),
  })
}
export const readStoryEvents = async (
  response: Response,
  emit: (event: TurnStreamEvent) => void,
  signal?: AbortSignal,
  opened?: () => void,
  broke?: () => void,
): Promise<boolean> => {
  if (!response.ok) throw await responseError(response)
  if (!response.body) throw new Error(t("common.actionFailed"))
  if (!signal?.aborted) opened?.()
  return readTurnEvents(broke ? watched(response.body, broke) : response.body, emit, signal)
}

/** A write to what a node keeps beside its scene: its notebook, or its branch's notes. */
export const saveBeside = async (
  story: StoryId,
  action: Extract<Action, { kind: "setNotebook" | "setNote" | "forgetNote" }>,
): Promise<void> => {
  const { node } = action
  const before = latest(log)
  const response = await postAction(action, story)
  let committed = false
  const ended = await readStoryEvents(response, (event) => {
    if (event.kind === "error") throw new Error(event.message)
    if (event.kind === "change" && event.node?.id === node) {
      committed = true
      if (latest(stories)?.current === story) {
        const current = latest(log)
        // It changes only the detail. A later checkout or amendment owns the newer timeline.
        updateTimeline(current === before ? event : { head: current.head })
      }
    }
  })
  if (!ended || !committed) throw new Error(t("common.saveFailed"))
  void fetchStories().catch(() => {})
}
export const saveNotebook = (story: StoryId, node: NodeId, notebook: StageNotebook): Promise<void> =>
  saveBeside(story, { kind: "setNotebook", node, notebook })

/** Starts keeping the branch's notes up to `node`; the listing says while it goes on. */
export const keepNotes = async (story: StoryId, node: NodeId): Promise<void> => {
  await responseValue(await callStory(`/api/nodes/${node}/dream`, { method: "POST" }, story))
  await fetchStories()
}
