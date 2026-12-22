import { latest } from "solid-js"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Listing } from "@effect-tavern/runtime/src/library.ts"
import type { SessionCommand } from "@effect-tavern/runtime/src/session.ts"
import type { WireCommand } from "@effect-tavern/runtime/src/session-command.ts"
import { readTurnEvents, type TurnStreamEvent } from "@effect-tavern/runtime/src/sse-stream.ts"
import { responseError } from "./response.ts"
import { callStory, req } from "./route.ts"
import { log } from "./turn-state.ts"
import { registry } from "./atom.ts"
import { stories } from "./library.ts"
import { updateTimeline } from "./story-events.ts"

/** A listing read or answered by a write keeps the client's own `current`: to a request that names no story (a tab on
 *  a card's page) the server names its newest, and which story the client is on is its tabs' (tabs.ts). The first
 *  listing, at boot, is taken as given. */
export const acceptListing = (l: Listing): void =>
  registry.update(stories, (prev) => (prev ? { ...l, current: prev.current } : l))
export const fetchStories = async (): Promise<void> => acceptListing(await req("GET /stories"))
export const postAction = (action: WireCommand, story?: StoryId, signal?: AbortSignal): Promise<Response> =>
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
  if (!response.body) throw new Error(`HTTP ${response.status}: no body`)
  if (!signal?.aborted) opened?.()
  return readTurnEvents(broke ? watched(response.body, broke) : response.body, emit, signal)
}

/** A write to what a node keeps beside its scene: its branch's notes. */
export const saveBeside = async (
  story: StoryId,
  action: Extract<SessionCommand, { kind: "setNote" | "forgetNote" }>,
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
        updateTimeline(current === before ? event : { head: current.head, revision: event.revision })
      }
    }
  })
  if (!ended || !committed) throw new Error("the stream ended before its write landed")
  void fetchStories().catch(() => {})
}

/** Keeps the branch's notes up to `node` (the dream command): the listing says while it goes on, and this answers
 *  once it is over, a failure thrown. */
export const keepNotes = async (story: StoryId, node: NodeId): Promise<void> => {
  const response = await postAction({ kind: "dream", node }, story)
  const ended = await readStoryEvents(
    response,
    (event) => {
      if (event.kind === "error") throw new Error(event.message)
    },
    undefined,
    () => void fetchStories().catch(() => {}),
  )
  await fetchStories()
  if (!ended) throw new Error("the stream ended before the notes were kept")
}
