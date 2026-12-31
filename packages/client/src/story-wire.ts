import { latest } from "solid-js"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Local } from "@effect-tavern/runtime/src/layer.ts"
import type { CardView, Listing, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { sameValue } from "@effect-tavern/runtime/src/same.ts"
import type { StorySync } from "@effect-tavern/runtime/src/projection.ts"
import type { SessionCommand } from "@effect-tavern/runtime/src/session.ts"
import type { WireCommand } from "@effect-tavern/runtime/src/session-command.ts"
import { readTurnEvents, type TurnStreamEvent } from "@effect-tavern/runtime/src/sse-stream.ts"
import { responseError, streamLost } from "./response.ts"
import { callStory, req } from "./route.ts"
import { registry } from "./atom.ts"
import { card } from "./card-view.ts"
import { stories } from "./library.ts"
import { updateTimeline } from "./story-events.ts"
import { activeOf, tabs, type Tab } from "./tab-state.ts"
import { contentRead, log, revision, runPlan, working } from "./turn-state.ts"

/** Whether two reads of a card's local row say the same thing: a card read that changes nothing keeps the `locals`
 *  dictionary as it was, so the sidebar reading it is not flushed. */
export const sameLocal = (a: Local | undefined, b: Local | undefined): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.id === b.id &&
    a.name === b.name &&
    a.card === b.card &&
    a.tags?.length === b.tags?.length &&
    (a.tags ?? []).every((tag, i) => tag === b.tags?.[i]))

/** A listing read or answered by a write keeps the client's own `current`: to a request that names no story (a tab on
 *  a card's page) the server names its newest, and which story the client is on is its tabs' (tabs.ts). The first
 *  listing, at boot, is taken as given. */
export const acceptListing = (l: Listing): void =>
  registry.update(stories, (prev) => (prev ? { ...l, current: prev.current } : l))
/** Patches one story row in `updated desc, id desc` order; returns false if the listing is not loaded or lacks it. */
export const patchStoryRow = (next: StoryRow): boolean => {
  const prev = registry.get(stories)
  if (!prev || !prev.stories.some((s) => s.id === next.id)) return false
  const rest = prev.stories.filter((s) => s.id !== next.id)
  const idx = rest.findIndex((s) => s.updated < next.updated || (s.updated === next.updated && s.id < next.id))
  const list = idx === -1 ? [...rest, next] : [...rest.slice(0, idx), next, ...rest.slice(idx)]
  registry.set(stories, { ...prev, stories: list })
  return true
}
/** Attempts to patch the active story's card standing plan/window in place from a clean `synced` frame.
 *  Returns `"patched"` when updated without network fetches, `"mismatch"` when local revision diverged, or `"fallback"`. */
export const patchStoryStanding = (
  synced: StorySync | undefined,
  clean: boolean,
  onCardPage: (t: Tab) => boolean,
): "patched" | "mismatch" | "fallback" => {
  if (!clean || !synced) return "fallback"
  const curRev = registry.get(revision)
  const revMatches = curRev === synced.revision
  if (!revMatches && curRev !== null && registry.get(stories)?.current === synced.story.id) return "mismatch"
  const t = activeOf(registry.get(tabs))
  const curCard = registry.get(card)
  if (
    t.story === synced.story.id &&
    !onCardPage(t) &&
    curCard !== null &&
    curCard.id === synced.story.card &&
    revMatches &&
    synced.plan !== undefined
  ) {
    registry.update(card, (v) =>
      v && v.id === synced.story.card
        ? {
            ...v,
            revision: synced.revision,
            plan: synced.plan,
            ...(synced.window !== undefined && { window: synced.window }),
            ...(synced.pipeline !== undefined && { pipeline: synced.pipeline }),
          }
        : v,
    )
    if (!registry.get(working)) registry.set(runPlan, null)
    return "patched"
  }
  return "fallback"
}
/** Reconciles the open story's cached choices with a fresh story CardView so deleted assets never stay stale. */
export const syncStoryChoices = (view: CardView, story?: StoryId): void => {
  if (view.revision === undefined) return
  const targetStory = story ?? registry.get(stories)?.current
  if (targetStory == null) return
  registry.update(stories, (prev) =>
    prev
      ? {
          ...prev,
          stories: prev.stories.map((s) =>
            s.id === targetStory && s.card === view.id && !sameValue(s.choices, view.choices)
              ? { ...s, choices: view.choices }
              : s,
          ),
        }
      : prev,
  )
}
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
  if (!response.body) throw streamLost()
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
  let synced: StorySync | undefined
  const ended = await readStoryEvents(response, (event) => {
    if (event.kind === "error") throw new Error(event.message)
    if (event.kind === "synced") {
      synced = event
      return
    }
    if (event.kind === "change" && event.node?.id === node) {
      committed = true
      if (latest(stories)?.current === story) {
        const current = latest(log)
        // It changes only the detail. A later checkout or amendment owns the newer timeline.
        updateTimeline(current === before ? event : { head: current.head, revision: event.revision })
      }
    }
  })
  if (!ended || !committed) throw streamLost()
  if (!(synced && patchStoryRow(synced.story))) void fetchStories().catch(() => {})
}

const isOpen = (story: StoryId): boolean => registry.get(stories)?.current === story
const rowOf = (story: StoryId | null | undefined): StoryRow | undefined =>
  registry.get(stories)?.stories.find((s) => s.id === story)
/** Reads what the background has written since the log was last read, and nothing else. Answers come back in no order:
 *  one from before what is here is put aside, and one that ran beside another write to the same node (an edit) is asked
 *  for again, so an answer never puts back what it predates. */
const readBackground = async (story: StoryId): Promise<void> => {
  for (;;) {
    const from = registry.get(contentRead)
    if (!isOpen(story) || from?.story !== story) return
    const before = registry.get(log).nodes
    const { nodes, contentRevision } = await req("GET /nodes", { story, query: { since: String(from.at) } })
    const read = registry.get(contentRead)
    if (!isOpen(story) || read?.story !== story || contentRevision <= read.at) return
    const { nodes: shown, head } = registry.get(log)
    const here = nodes.filter(({ id }) => shown.has(id))
    if (here.some(({ id }) => shown.get(id) !== before.get(id))) continue
    const updated = here.filter((node) => !sameValue(shown.get(node.id), node))
    if (updated.length) updateTimeline({ updated, head })
    registry.set(contentRead, { story, at: contentRevision })
    return
  }
}
/** Whether the listing says the background has written what the log has not read. */
export const isBehind = (): boolean => {
  const read = registry.get(contentRead)
  const row = rowOf(registry.get(stories)?.current)
  return !!row && read?.story === row.id && row.contentRevision > read.at
}
/** What runs beside the turns (notes, motifs) is known by the listing alone: whenever it has gone
 *  further than the log, the nodes written since are read. A read that failed is asked for again by the next listing. */
export const watchBackground = (): (() => void) => {
  let reading = false
  const look = (): void => {
    const story = registry.get(stories)?.current
    if (reading || story == null || !isBehind()) return
    reading = true
    void readBackground(story).then(
      () => {
        reading = false
        look()
      },
      () => {
        reading = false
      },
    )
  }
  const offs = [registry.subscribe(stories, look), registry.subscribe(contentRead, look)]
  return () => offs.forEach((off) => off())
}

/** Keeps the branch's notes up to `node` (the dream command): the listing says while it goes on, and this answers
 *  once it is over, a failure thrown. */
export const keepNotes = async (story: StoryId, node: NodeId): Promise<void> => {
  const response = await postAction({ kind: "dream", node }, story)
  let synced: StorySync | undefined
  const ended = await readStoryEvents(
    response,
    (event) => {
      if (event.kind === "error") throw new Error(event.message)
      if (event.kind === "synced") synced = event
    },
    undefined,
    () => void fetchStories().catch(() => {}),
  )
  if (!ended) {
    await fetchStories()
    throw streamLost()
  }
  if (!(synced && patchStoryRow(synced.story))) await fetchStories()
}
