import type {
  CardInstallResult,
  CheckpointStatus,
  RoutePayload,
  RouteSuccess,
  TimelineSnapshot,
} from "@effect-tavern/runtime/src/api.ts"
import type { CardId, NodeId, PackId, PersonaId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type {
  Listing,
  DepotRow,
  DepotView,
  Persona,
  CardView,
  CardRow as ShelfCard,
} from "@effect-tavern/runtime/src/library.ts"
export type { CheckpointStatus }
export type { Listing } from "@effect-tavern/runtime/src/library.ts"
import { host, runHostSave, saveFile } from "./host.ts"
import { t } from "./i18n.ts"
import { responseError, responseValue } from "./response.ts"
import type { ListedModel as Listed } from "@effect-tavern/provider/src/providers.ts"
import { readCache } from "./read-cache.ts"
import { make, registry } from "./atom.ts"
import { createStageSync, tierOf } from "./stage-sync.ts"
import type { ActiveContextView, NoteText, TurnDetail } from "@effect-tavern/runtime/src/projection.ts"
// The seam to packages/server: `GET /card`, `GET /nodes` (nodes and head) and the library (`/stories`, `/personas`,
// `/locals`, `/cards/<id>/local`) are the snapshot, `POST /` is one action whose events come back as SSE. A story call (open, new, delete)
// answers the listing with the story to be on (`current`, none on an empty library): the client names it on every
// request after, and pages.ts lands on it (timeline cleared, the unified draft restored; a delete that leaves the open
// story open only replaces the listing). A new story is of a card (`POST /stories {card}`); a card's page is readable
// before any story of it (`GET /cards/<id>`). The manager's search (`GET /stories/search`) and the exports
// (`/stories/<id>/export.md|json`, plain links the browser downloads) are the manager's (stories.ts, side.tsx).
// The drop command (`POST /`) takes a node and everything under it: the Timeline's branch delete.
// The turn is the server's, not the response's: closing a stream only stops reading it. `POST /stop` is the stop
// (before the turn's node is written the turn is withdrawn, after it the prose halts and the node comes down the
// same stream); `GET /turn` picks up the turn in flight on a story the client lands on (204 when there is none).
import type { DecisionConfig, DecisionProbe } from "@effect-tavern/provider/src/decision.ts"
import type { Probe, Provider, SecretView } from "@effect-tavern/provider/src/providers.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { StorybookSpec } from "@effect-tavern/runtime/src/storybook.ts"
import type { PipelinePolicy } from "@effect-tavern/runtime/src/plan.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { acceptListing, fetchStories, postAction, readStoryEvents } from "./story-wire.ts"
import { callStory as call, req, request } from "./route.ts"
import type { ModelId, ProviderId, RunId } from "@effect-tavern/runtime/src/ids.ts"
export { fetchStories } from "./story-wire.ts"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { SessionCommand, Routing } from "@effect-tavern/runtime/src/session.ts"
import type {
  CheckpointConflict,
  CheckpointKind,
  CheckpointMutation,
  CheckpointStanding,
} from "@effect-tavern/runtime/src/storage.ts"
import { isIncompleteStream } from "@effect-tavern/runtime/src/sse-stream.ts"
import type { Call } from "./inspect.ts"
import type { Hit } from "./stories.ts"
import { apply, updateTimeline } from "./story-events.ts"
import { emptyStory, openStreams, log, revision, runPlan, working, type Wire } from "./turn-state.ts"
import type { WireCommand } from "@effect-tavern/runtime/src/session-command.ts"
import {
  keeping,
  preparing,
  cards,
  depots,
  hats,
  locals,
  nameTable,
  packs,
  personas,
  providers,
  routing,
  secrets,
  decision,
  defaultProxy,
  stories,
} from "./library.ts"
import { card } from "./card-view.ts"
import { activeOf, tabs, type Tab } from "./tab-state.ts"
import type { Ends } from "./turn-transport.ts"
export type { Ends } from "./turn-transport.ts"

const base = "/api"
/** A body or its {error}: a non-2xx answer throws the server's reason. */
const got = async <T>(res: Promise<Response>): Promise<T> => responseValue<T>(await res)

const contextVersion = make((get) => [get(log), get(card)])
const contexts = readCache<ActiveContextView>(1)
const selectedStory = make((get) => get(stories)?.current)
const storyUpdated = make((get) => {
  const listing = get(stories)
  return listing?.stories.find((row) => row.id === listing.current)?.updated
})
const detailVersion = make((get) => [get(log), get(selectedStory), get(storyUpdated), get(preparing), get(keeping)])
const details = readCache<TurnDetail>(8)
const traces = readCache<readonly Call[]>(1)
const notes = readCache<NoteText>(16)
// Include story identity even when two stories use the same numeric node id.
const readKey = (node: NodeId | null) => `${registry.get(stories)?.current}/${node}`
export const fetchContext = (node: NodeId | null): Promise<RouteSuccess<"GET /context">> =>
  contexts(readKey(node), registry.get(contextVersion), () =>
    req("GET /context", { query: { node: String(node ?? "root") } }),
  )
export const fetchDetail = (node: NodeId): Promise<RouteSuccess<"GET /nodes/:id/detail">> =>
  details(readKey(node), detailVersion(), () => req("GET /nodes/:id/detail", { params: { id: node } }))
export const fetchTrace = (node: NodeId): Promise<readonly Call[]> =>
  traces(readKey(node), detailVersion(), () => req("GET /nodes/:id/trace", { params: { id: node } }))
/** One note in force at `node`, in full. */
export const fetchNote = (node: NodeId, key: string): Promise<NoteText> =>
  notes(`${readKey(node)}/${key}`, detailVersion(), () =>
    req("GET /nodes/:id/note", { params: { id: node }, query: { key } }),
  )

/** A story's nodes read; the returned call puts them in the log. Apart, so a story opened lands whole (reading.ts). */
export const readNodes = async (story: StoryId | null): Promise<() => void> => {
  const landed = stage.nodesRead()
  const snapshot = await req("GET /nodes", { story })
  return () => {
    registry.set(log, L.of(snapshot))
    registry.set(revision, snapshot.revision)
    registry.set(emptyStory, snapshot.empty)
    landed()
  }
}
export const fetchNodes = async (): Promise<void> => {
  const story = registry.get(stories)?.current ?? null
  const land = await readNodes(story)
  if ((registry.get(stories)?.current ?? null) === story) land()
}
/** Read-only timeline snapshot for any story by id (used by Prompt Tree story-branch mode without switching active story). */
export const fetchStoryNodes = (storyId: StoryId, signal?: AbortSignal): Promise<TimelineSnapshot> =>
  req("GET /nodes", { story: storyId, signal })

/** The body of `POST /preview` (runtime preview-request.ts): one of three nesting facets, the template alone, a card
 *  at an opening, or a story's node. */
export type PreviewRequest = RoutePayload<"POST /preview">
/** A card preview's state values over its opening's, by path. */
export type PreviewFields = NonNullable<Extract<PreviewRequest, { facet: "card" }>["fields"]>

/** Read-only Prompt Tree Stage 1 (`narrate`) preview: zero LLM calls, zero DB writes. It reads the sum of every asset
 *  and the routing, so it is sent once the writes already on their way have landed: an editor left with Back saves as
 *  it goes, and the preview it returns to must not read what was there before. */
export const fetchPreview = async (
  body: PreviewRequest,
  signal?: AbortSignal,
): Promise<RouteSuccess<"POST /preview">> => {
  await writesLanded()
  return req("POST /preview", { payload: body, signal })
}
const sameNames = (a: Local["names"], b: Local["names"]): boolean => {
  if (a === b) return true
  const keys = Object.keys(a ?? {})
  return keys.length === Object.keys(b ?? {}).length && keys.every((k) => a?.[k] === b?.[k])
}
/** Whether two reads of a card's local row say the same thing: a card read that changes nothing keeps the `locals`
 *  dictionary as it was, so the sidebar reading it is not flushed. */
export const sameLocal = (a: Local | undefined, b: Local | undefined): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.id === b.id &&
    a.name === b.name &&
    a.card === b.card &&
    a.pack === b.pack &&
    a.persona === b.persona &&
    a.tags?.length === b.tags?.length &&
    (a.tags ?? []).every((tag, i) => tag === b.tags?.[i]) &&
    sameNames(a.names, b.names))
let cardRead = 0 // a newer card read supersedes an older refresh, even on the same tab
const cardOf = async (read: () => Promise<CardView>): Promise<() => void> => {
  const request = ++cardRead
  const landed = stage.cardRead()
  const view = await read()
  return () => {
    if (request !== cardRead) return
    registry.set(card, view)
    registry.update(locals, (m) => (sameLocal(m[view.id], view.local) ? m : { ...m, [view.id]: view.local }))
    landed()
  }
}
const readCardAt = async (read: () => Promise<CardView>, current: () => boolean): Promise<void> => {
  const land = await cardOf(read)
  if (current()) land()
}
/** A story's card read; the returned call puts it in the view (as `readNodes`). */
export const readCard = (story: StoryId): Promise<() => void> => cardOf(() => req("GET /card", { story }))
export const fetchCard = (current: () => boolean = () => true): Promise<void> =>
  readCardAt(() => req("GET /card"), current)
/** A card's page by id, no story needed: where an empty library lands. */
export const fetchCardOf = (id: string, current: () => boolean = () => true): Promise<void> =>
  readCardAt(() => req("GET /cards/:id", { params: { id } }), current)
/** A node and everything under it dropped (the drop command), decided on the story as this client last read it: one
 *  the story has moved past since is refused, and the story read again. */
export const dropNodes = async (id: NodeId): Promise<void> => {
  const seen = registry.get(revision)
  const response = await postAction({ kind: "drop", node: id, ...(seen !== null && { expectedRevision: seen }) })
  if (response.status === 409) await fetchNodes() // stale, or a turn in flight: the story as it stands now
  await readStoryEvents(response, (e) => {
    if (e.kind === "error") throw new Error(e.message)
    if (e.kind === "change") updateTimeline(e)
  })
  readPlan()
  await fetchStories() // the head moved: the row's last line and size follow
}
export const fetchPersonas = async (): Promise<void> => registry.set(personas, await req("GET /personas"))
/** The card page and its tools edit preferences for the next opening, even when Begin reuses a zero-node story. */
export const onCardPage = (t: Tab): boolean => t.page === "card" || t.under.includes("card")
export const fetchTabCard = async (t: Tab, valid: () => boolean): Promise<void> => {
  if (t.card === null) return
  const own = registry.get(stories)?.stories.find((s) => s.id === t.story)?.card === t.card
  await (own && !onCardPage(t) ? fetchCard(valid) : fetchCardOf(t.card, valid))
}
const activeTab = () => activeOf(registry.get(tabs))
/** The open story's view read again once its head may have moved (its runs over, a branch dropped): the plan the view
 *  carries stands at the head. A run's frozen plan stands until then (turn-state.ts `storyPlan`). */
const readPlan = (): void => {
  const t = activeTab()
  const own = t.story !== null && !onCardPage(t) && registry.get(card)?.id === t.card
  void (own ? fetchCard(() => activeTab() === t) : Promise.resolve())
    .catch(() => {}) // a failed read leaves the view as it was; the next run's end reads again
    .finally(() => !registry.get(working) && registry.set(runPlan, null))
}
/** The active stage's reads after asset writes (stage-sync.ts): every write below that changes what the card view
 *  says (packs, names, products, persona, snippets, format keys) reports to it as it is sent; a tab switched meanwhile
 *  keeps a read from landing on the wrong card. */
export const stage = createStageSync({
  tier: () => tierOf(activeTab().page),
  view: () => registry.get(card),
  storyCard: () => {
    const story = activeTab().story
    return story === null
      ? null
      : (registry.get(stories)?.stories.find((s) => s.id === story)?.card ?? activeTab().card)
  },
  readCard: async () => {
    const t = activeTab()
    await fetchTabCard(t, () => activeTab() === t)
    return activeTab() === t
  },
  readNodes: async () => {
    const story = registry.get(stories)?.current
    await fetchNodes()
    return registry.get(stories)?.current === story
  },
})
/** The player's row on every card on the shelf, in one answer (`GET /locals`): in the app each request ends in
 *  synchronous calls to the host's SQLite on the page's own thread, and a request a card is what a cold start cannot
 *  afford (#226). The answer is the whole map: a card gone from the shelf is gone from it. */
export const fetchLocals = async (): Promise<void> => registry.set(locals, await req("GET /locals"))

// The story calls answer the listing with the story to be on; what the client does with it is pages.ts's (`land`).
export const openStory = (id: StoryId): Promise<Listing> =>
  req("PUT /stories/:id", { params: { id }, payload: { open: true } })
export const newStory = (card: CardId): Promise<Listing> => req("POST /stories", { payload: { card } })
export const deleteStory = (id: StoryId): Promise<Listing> => req("DELETE /stories/:id", { params: { id } })
/** The cleanup: several at once (`DELETE /stories` with the ids), one listing back. */
export const deleteStories = (ids: readonly StoryId[]): Promise<Listing> => req("DELETE /stories", { payload: { ids } })
/** One story's own metadata (`PATCH /stories/:id`): its row comes back alone and takes that row's place in the
 *  listing; no other row moves. Each goes out once the story writes before it have answered, so an older row never
 *  lands over a newer one, and a read after `writesLanded` sees it. */
const patchStory = (id: StoryId, change: RoutePayload<"PATCH /stories/:id">): Promise<void> =>
  writes.story.run(String(id), async () => {
    const { story } = await req("PATCH /stories/:id", { params: { id }, payload: change })
    registry.update(stories, (prev) =>
      prev ? { ...prev, stories: prev.stories.map((s) => (s.id === story.id ? story : s)) } : prev,
    )
  })
/** A name the player gives the story; blank clears it. */
export const nameStory = (id: StoryId, title: string): Promise<void> => patchStory(id, { title })
/** Starred or not: the same write as a name. */
export const starStory = (id: StoryId, starred: boolean): Promise<void> => patchStory(id, { starred })
/** Follow the card's own persona or snapshot the current library default. */
export const followStoryPersona = (id: StoryId): Promise<void> => stage.wrote(patchStory(id, { follow: true }))
export const pickStoryPersona = (id: StoryId, persona: PersonaId | null): Promise<void> =>
  stage.wrote(patchStory(id, { persona }))
/** This story's window ceiling (runtime budget.ts; null: the install's), and its stage policy, whole (null: the card's). */
export const setStoryBudget = (id: StoryId, budget: RoutePayload<"PATCH /stories/:id">["budget"]): Promise<void> =>
  stage.wrote(patchStory(id, { budget }))
export const setStoryPolicy = (id: StoryId, policy: PipelinePolicy | null): Promise<void> =>
  stage.wrote(patchStory(id, { policy }))
/** The manager's search: the stories whose turns hold `q`, as hits by story (stories.ts `Hit`). */
export const searchStories = (q: string): Promise<Hit[]> => req("GET /stories/search", { query: { q } })
/** Where a story's export is: a link the browser downloads (the server names the file by the title). */
export const exportUrl = (id: StoryId, ext: "md" | "json"): string => `${base}/stories/${id}/export.${ext}`
function serialWrites() {
  let last = Promise.resolve()
  let owner: string | undefined
  const settle = () => last.catch(() => {})
  return {
    run(id: string, write: () => Promise<void>) {
      owner = id
      return (last = settle().then(write))
    },
    pending: (id?: string) => (id === undefined || owner === id ? last : settle()),
    settle,
    reloaded(id: string) {
      if (owner === id) owner = undefined
    },
  }
}
const writes = {
  card: serialWrites(),
  local: serialWrites(),
  pack: serialWrites(),
  persona: serialWrites(),
  hat: serialWrites(),
  story: serialWrites(),
}
type RowKind = keyof typeof writes
export const pendingAssetWrite = (kind: RowKind, id?: string) => writes[kind].pending(id)
export const settleAssetWrites = (kind: RowKind) => writes[kind].settle()
/** A persona's name, text or default is what the card under any page may wear (the install's first is its default). */
export const putPersona = (id: PersonaId, edit: (p: Persona) => Persona): Promise<void> =>
  stage.wrote(
    writes.persona.run(id, async () => {
      const { id: _, ...body } = edit(registry.get(personas).find((p) => p.id === id) ?? { id, name: "", text: "" })
      registry.set(personas, await req("PUT /personas/:id", { params: { id }, payload: body }))
    }),
  )
export const deletePersona = (id: string): Promise<void> =>
  stage.wrote(
    (async () => {
      registry.set(personas, await req("DELETE /personas/:id", { params: { id } }))
      await Promise.all([fetchLocals(), fetchStories()]) // the pick on any card or story it held is gone with it
    })(),
  )
export const pendingLocalWrite = () => pendingAssetWrite("local")
/** Apply each edit to the last acknowledged local row for `cardId`, including edits queued in the same blur/click sequence. */
type LocalMetadata = Pick<Local, "tags" | "persona">
/** The card view wears the row's pack, names and persona: a write of those reports to the stage, a tags-only one does
 *  not (the view's `local` is replaced in place). */
const writeLocal = (
  cardId: CardId,
  send: (row: Local) => Promise<Local>,
  { reports = true }: { reports?: boolean } = {},
): Promise<void> => {
  const write = writes.local.run(cardId, async () => {
    const current = registry.get(locals)[cardId] ??
      (registry.get(card)?.id === cardId ? registry.get(card)?.local : undefined) ?? {
        id: "local",
        name: cardId,
        card: cardId,
      }
    const saved = await send(current)
    registry.update(locals, (m) => ({ ...m, [cardId]: saved }))
    registry.update(card, (v) => (v?.id === cardId ? { ...v, local: saved } : v))
  })
  return reports ? stage.wrote(write) : write
}

/** The row's tags and persona pick. `reports`: the stage re-reads the card after the write, as a persona pick the
 *  card view wears asks; a tags-only edit, or a pick a reporting story write follows, leaves it out. */
export const putLocalMetadata = (
  id: CardId,
  edit: (row: Local) => LocalMetadata,
  { reports = false }: { reports?: boolean } = {},
) =>
  writeLocal(
    id,
    (row) => {
      const { persona, tags } = edit(row)
      return req("PUT /cards/:id/local", { params: { id }, payload: { persona, tags } })
    },
    { reports },
  )
export const pickLocalPack = (card: CardId, pack?: PackId | null, reuseStory?: StoryId): Promise<void> =>
  writeLocal(card, () =>
    req("PUT /cards/:id/local/pack", { params: { id: card }, payload: { pack, reuseStory } }),
  ).then(() => (reuseStory === undefined ? undefined : fetchStories()))
/** At Begin a reused empty story takes the same current card preference as a newly created story. */
export const useCardPack = async (id: StoryId) =>
  acceptListing(await req("PUT /stories/:id", { params: { id }, payload: { useCardPack: true } }))
export const pickStoryPack = (id: StoryId, pack: PackId | null): Promise<void> => stage.wrote(patchStory(id, { pack }))

// The settings (/providers, /secrets, /routing, /hats): each write answers the list it changed, which replaces the
// atom; nothing is optimistic. A key goes up once (POST /secrets) and comes back as a hint only;
// the eye and copy read one value on purpose (secretValue).
export const fetchCards = async (): Promise<void> => registry.set(cards, await req("GET /cards"))
// The shelf and the card libraries (server shelf.ts, depot.ts). A card arrives as a file (its text, or a .zip bundle
// with its files: the server tells them apart by the first bytes) or from a library; both
// answer the shelf with the card's row, and both refuse an id already there (`card-exists`) until asked with `replace`.
// The card under the page may be the one replaced, so its view is read again.
const shelved = (answer: Promise<CardInstallResult>): Promise<ShelfCard> =>
  stage.wrote(
    answer.then(({ card: row, cards: list }) => {
      registry.set(cards, list)
      return row
    }),
  )
/** A file's bytes go up as they are, never as a File or Blob: WebKit hands the app's custom scheme no Blob body
 *  (docs/standards/app.md). */
export const importCard = (body: string | ArrayBuffer, replace = false): Promise<ShelfCard> =>
  shelved(got(call(`${base}/cards${replace ? "?replace=1" : ""}`, { method: "POST", body })))
/** Parses a raw YAML/JSON external storybook on the server and returns the decoded spec. */
export const parseStorybook = async (text: string): Promise<StorybookSpec> =>
  (await got<{ storybook: StorybookSpec }>(call(`${base}/storybook/parse`, { method: "POST", body: text }))).storybook
/** One card at its own https link: the server reads it once and it goes through the same gate as a file. */
export const importLink = (url: string, replace = false): Promise<ShelfCard> =>
  shelved(req("POST /cards/link", { payload: { url, replace } }))
// The workshop (server shelf.ts `create`, `whole`, `save`): a blank card, the card whole with its revision, and the
// card written whole from that revision. There is no copy beside the card, so a save is the card from then on; it
// answers the shelf like any other arrival, and the revision the next save is written from. `last` is a save on the
// way out of the window: sent `keepalive`, so it outlives the page, where the body is small enough to be allowed to.
export const newCard = (title: string): Promise<ShelfCard> => shelved(req("POST /cards/new", { payload: { title } }))
/** Ensures the built-in free-chat blank card exists on the shelf (idempotent, lazy on first home send). */
export const ensureFreeChat = (title?: string): Promise<ShelfCard> =>
  shelved(req("POST /cards/free-chat", { payload: title ? { title } : {} }))
export const wholeCard = (id: string): Promise<RouteSuccess<"GET /cards/:id/whole">> =>
  req("GET /cards/:id/whole", { params: { id } })
export const saveCard = (card: Card, rev: string, last = false): Promise<string> =>
  stage.wrote(
    req("PUT /cards/:id/whole", { params: { id: card.id }, payload: { card, rev }, keepalive: last }).then((answer) => {
      registry.set(cards, answer.cards)
      return answer.rev
    }),
  )
/** Gone from the shelf, together with its stories and local row. pages.ts `removeCard` cleans up open tabs. */
export const removeCard = async (id: string): Promise<void> => {
  registry.set(cards, await req("DELETE /cards/:id", { params: { id } }))
  if (registry.get(card)?.id === id) registry.set(card, null)
  // the player's row and stories on it went with it on the server
  registry.update(locals, ({ [id]: _gone, ...rest }) => rest)
  registry.update(stories, (s) =>
    s
      ? {
          current: s.stories.find((r) => r.id === s.current)?.card === id ? null : s.current,
          stories: s.stories.filter((r) => r.card !== id),
        }
      : s,
  )
}
/** Where a card downloads from as a file: a plain link, the browser's own download. The server answers a .zip when
 *  the card carries files of its own, else its YAML, and names the file either way. */
export const cardFile = (id: string): string => `${base}/cards/${encodeURIComponent(id)}/export`

// A file the page made (a pack, the lexicon), saved: the host seam's (host.ts), where the browser downloads it and
// the app's host has the player pick the place.
export { saveFile }
/** Fetches `href` and hands its bytes and `content-disposition` filename to the standalone host's native save dialog. */
const downloadHref = (href: string): Promise<boolean> =>
  runHostSave(async (h) => {
    const r = await fetch(href)
    if (!r.ok) throw await responseError(r)
    const named = r.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
    return h.save(await r.blob(), named ? decodeURIComponent(named) : href.slice(href.lastIndexOf("/") + 1))
  })
/** Fetches `href` and saves it under its `content-disposition` filename (native picker in the app, browser download otherwise). */
export const saveUrl = async (href: string): Promise<boolean> => {
  if (host()) return downloadHref(href)
  const r = await fetch(href)
  if (!r.ok) throw await responseError(r)
  const named = r.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
  return saveFile(await r.blob(), named ? decodeURIComponent(named) : href.slice(href.lastIndexOf("/") + 1))
}
/** Downloads via browser natively, or fetches and hands to the host app (returning false if picker cancelled). */
export const onDownload = (e: MouseEvent & { currentTarget: HTMLAnchorElement }): Promise<boolean> | undefined =>
  host() ? (e.preventDefault(), downloadHref(e.currentTarget.href)) : undefined
const fetchDepots = async (): Promise<void> => registry.set(depots, await req("GET /depots"))
export const addDepot = async (location: string): Promise<readonly DepotRow[]> => {
  const rows = await req("POST /depots", { payload: { location } })
  registry.set(depots, rows)
  return rows
}
export const removeDepot = async (id: string): Promise<void> =>
  registry.set(depots, await req("DELETE /depots/:id", { params: { id } }))
export const viewDepot = (id: string): Promise<DepotView> => req("GET /depots/:id", { params: { id } })
export const pullCard = (depot: string, entry: CardId, replace = false): Promise<ShelfCard> =>
  shelved(req("POST /depots/:id/pull", { params: { id: depot }, payload: { entry, replace } }))
export const fetchNames = async (): Promise<void> => registry.set(nameTable, await req("GET /models/names"))
/** Asks models.dev for the table now; rejects when the host cannot reach it. */
export const pullNames = async () => {
  const next = await req("POST /models/names")
  registry.set(nameTable, next)
  return next
}
export const fetchProviders = async (): Promise<void> => registry.set(providers, await req("GET /providers"))
let providerWrite = Promise.resolve()
const writeProvider = (run: () => Provider | undefined): Promise<void> =>
  (providerWrite = providerWrite
    .catch(() => {})
    .then(async () => {
      const entry = run()
      if (!entry) return
      const { id, ...body } = entry
      registry.set(providers, await req("PUT /providers/:id", { params: { id }, payload: body }))
      await rerouted(req("GET /routing"))
    }))
export const putProvider = (entry: Provider): Promise<void> => writeProvider(() => entry)
export const patchProvider = (id: Provider["id"], fn: (p: Provider) => Provider): Promise<void> =>
  writeProvider(() => {
    const cur = registry.get(providers).find((p) => p.id === id)
    return cur && fn(cur)
  })
export const deleteProvider = async (id: string): Promise<void> => (
  registry.set(providers, await req("DELETE /providers/:id", { params: { id } })),
  await rerouted(req("GET /routing"))
)
export type { ListedModel as Listed } from "@effect-tavern/provider/src/providers.ts"
export const listModels = (id: string): Promise<Listed[]> => req("GET /providers/:id/models", { params: { id } })
export const testProvider = (id: ProviderId, model?: ModelId): Promise<Probe[]> =>
  req("POST /providers/:id/test", { params: { id }, payload: model === undefined ? {} : { model } })
const fetchSecrets = async (): Promise<void> => registry.set(secrets, await req("GET /secrets"))
export const addSecret = async (s: { name: string; type?: SecretView["type"]; value: string }): Promise<SecretView> => {
  const made = await req("POST /secrets", { payload: s })
  await fetchSecrets()
  return made
}
export const setSecret = async (
  id: string,
  s: { name: string; type?: SecretView["type"]; value?: string }, // a value replaces the key in place, and retypes it when no type is given
): Promise<void> => registry.set(secrets, await req("PUT /secrets/:id", { params: { id }, payload: s }))
/** The one key the server answers (GET /secrets/<id>/value): read per click for the eye or copy, kept nowhere. */
export const secretValue = async (id: string): Promise<string> =>
  (await req("GET /secrets/:id/value", { params: { id } })).value
export const deleteSecret = async (id: string): Promise<void> =>
  registry.set(secrets, await req("DELETE /secrets/:id", { params: { id } }))
export const putDefaultProxy = async (value: string | false | null): Promise<void> =>
  registry.set(defaultProxy, await req("PUT /network/proxy", { payload: value }))
const fetchDecision = async (): Promise<void> => registry.set(decision, await req("GET /decision"))
const decisionWrites = serialWrites()
export const putDecision = (edit: (saved: DecisionConfig | null) => DecisionConfig | null): Promise<void> =>
  decisionWrites.run("decision", async () => {
    const next = edit(registry.get(decision))
    if (next) registry.set(decision, await req("PUT /decision", { payload: next }))
  })
/** One minimal real request through the saved config (POST /decision/test); a refusal is its configuration. */
export const testDecision = async (): Promise<DecisionProbe> => {
  await decisionWrites.settle()
  return req("POST /decision/test")
}
export const fetchRouting = async (): Promise<void> => registry.set(routing, await req("GET /routing"))
/** The routing row after a write that may move a story's window: its view is read again (stage-sync.ts), plan and all. */
const rerouted = async (row: Promise<Routing>): Promise<void> => registry.set(routing, await stage.wrote(row))
let routingWrite: Promise<void> = Promise.resolve()
/** Each click edits the route acknowledged by the previous write, even when several clicks arrive together. */
export const putRouting = (edit: (r: Routing) => Routing): Promise<void> =>
  (routingWrite = routingWrite
    .catch(() => {})
    .then(() => rerouted(req("PUT /routing", { payload: edit(registry.get(routing)) }))))
export const fetchHats = async (): Promise<void> => registry.set(hats, await req("GET /hats"))
export const putHat = ({ id, ...body }: Hat): Promise<void> =>
  writes.hat.run(id, async () => registry.set(hats, await req("PUT /hats/:id", { params: { id }, payload: body })))
/** Every write still on its way, each settled (a refused one stands refused; the read after it reads what is there). */
const writesLanded = (): Promise<unknown> =>
  Promise.all([...Object.values(writes).map((w) => w.settle()), routingWrite.catch(() => {})])
export const deleteHat = async (id: string): Promise<void> => {
  registry.set(hats, await req("DELETE /hats/:id", { params: { id } }))
  await fetchRouting() // any routing slot naming it is cleared with it
}
export const fetchPacks = async (): Promise<void> => registry.set(packs, await req("GET /packs"))
export const pendingPackWrite = () => pendingAssetWrite("pack")
export const transferPackItems = (
  body: RoutePayload<"POST /pack-transfers">,
): Promise<RouteSuccess<"POST /pack-transfers">> =>
  stage.wrote(
    req("POST /pack-transfers", { payload: body }).then(async (result) => {
      await fetchPacks()
      return result
    }),
  )
/** Apply each edit to the last acknowledged row for `id` (the `packs` atom; a row it lacks starts bare), serially, as
 *  local edits do: two edits in one blur/click sequence never overwrite each other. */
export const putPack = (id: PackId, edit: (p: Layer) => Layer): Promise<void> =>
  stage.wrote(
    writes.pack.run(id, async () => {
      const current = registry.get(packs).find((p) => p.id === id) ?? { id, name: id }
      const { id: _, ...body } = edit(current)
      registry.set(packs, await req("PUT /packs/:id", { params: { id }, payload: body }))
    }),
  )
export const forkPack = async (id: string): Promise<Layer> => {
  await pendingPackWrite()
  const pack = await req("POST /packs/:id/fork", { params: { id }, payload: { fallbackName: t("packs.newPack") } })
  await fetchPacks()
  return pack
}

export type ToggleKind = RoutePayload<"PUT /packs/:id/toggle">["kind"]
/** A switch on a pack or a card: each answers its own row, which replaces the one in its list. */
export const toggleAsset = (
  owner: "cards" | "packs",
  source: string,
  kind: ToggleKind,
  id: string,
  enabled: boolean,
): Promise<void> => {
  const toggle = { params: { id: source }, payload: { kind, id, enabled } }
  return stage.wrote(
    owner === "packs"
      ? writes.pack.run(source, async () => {
          const { pack } = await req("PUT /packs/:id/toggle", toggle)
          registry.update(packs, (list) => list.map((p) => (p.id === source ? { ...pack, default: p.default } : p)))
        })
      : writes.card.run(source, async () => {
          const { card: row } = await req("PUT /cards/:id/toggle", toggle)
          registry.update(cards, (list) => list.map((c) => (c.id === source ? row : c)))
        }),
  )
}
export const deletePack = (id: string): Promise<void> =>
  stage.wrote(
    (async () => {
      registry.set(packs, await req("DELETE /packs/:id", { params: { id } }))
      await Promise.all([fetchLocals(), fetchStories()])
    })(),
  )

/** An asset put back on the server (a checkpoint's revert): its list read again, the stage told it changed. */
export async function reloadAsset(kind: CheckpointKind, id: string): Promise<void> {
  if (kind === "hat") {
    await fetchHats()
    writes.hat.reloaded(id)
    return
  }
  await stage.wrote<unknown>(
    kind === "card" ? fetchCards() : kind === "pack" ? Promise.all([fetchPacks(), fetchLocals()]) : fetchPersonas(),
  )
  if (kind !== "card") writes[kind].reloaded(id)
}

export type CheckpointOutcome =
  | ({ ok: true } & CheckpointStatus)
  | ({ ok: false; code: "checkpoint-changed" } & CheckpointStatus)
  | { ok: false; code: "checkpoint-conflict"; conflict: CheckpointConflict }

export const fetchCheckpoint = (kind: CheckpointKind, id: string, signal?: AbortSignal): Promise<CheckpointStatus> =>
  req("GET /checkpoints/:kind/:id", { params: { kind, id }, signal })

export const mutateCheckpoint = async (
  kind: CheckpointKind,
  id: string,
  body: CheckpointMutation,
): Promise<CheckpointOutcome> => {
  const res = await request("POST /checkpoints/:kind/:id", { params: { kind, id }, payload: body })
  if (res.ok) {
    const data = await responseValue<CheckpointStatus>(res)
    return { ok: true, ...data }
  }
  if (res.status === 409) {
    const clone = res.clone()
    let payload: unknown
    try {
      payload = await res.json()
    } catch {
      throw await responseError(clone)
    }
    if (payload && typeof payload === "object" && "code" in payload) {
      if (payload.code === "checkpoint-changed" && "standing" in payload) {
        const data = payload as { standing: CheckpointStanding; rev?: string }
        return {
          ok: false,
          code: "checkpoint-changed",
          standing: data.standing,
          ...(data.rev !== undefined && { rev: data.rev }),
        }
      }
      if (payload.code === "checkpoint-conflict" && "conflict" in payload) {
        const data = payload as { conflict: CheckpointConflict }
        return { ok: false, code: "checkpoint-conflict", conflict: data.conflict }
      }
    }
    throw await responseError(clone)
  }
  throw await responseError(res)
}
/** What the settings page reads when it opens (pages.ts): every list it draws, the cards and the model names its
 *  menus name things by. */
export const fetchSettings = (): Promise<unknown> =>
  Promise.all([
    fetchProviders(),
    fetchSecrets(),
    fetchRouting(),
    fetchDecision(),
    req("GET /network/proxy").then((value) => registry.set(defaultProxy, value)),
    fetchHats(),
    fetchPacks(),
    fetchCards().then(fetchLocals),
    fetchDepots(),
    fetchNames(),
  ])

/** Sends one action; returns what closes its stream (the turn goes on on the server). */
export const send = (action: WireCommand, ends?: Ends): (() => void) =>
  listen((signal) => postAction(action, undefined, signal), apply, ends)
/** Starts an action on a specific story id without touching the active tab's slots (used when a home send finishes
 *  after the player switched tabs: once the server accepts the request, the turn runs to completion on the server). */
export const sendTo = async (storyId: StoryId, action: SessionCommand): Promise<void> => {
  const res = await postAction(action, storyId)
  if (!res.ok) throw await responseError(res)
  void res.body?.cancel().catch(() => {})
}
/** The turn in flight on this story, if any (`GET /turn`): its `attach` then its events; returns what closes it. */
export const attach = (ends?: Ends): (() => void) => listen((signal) => call(`${base}/turn`, { signal }), apply, ends)
/** The player's stop (`POST /stop`) for the run named, or whatever runs now: "withdrawn" before the run's node is
 *  written, "halted" after it, null when it stopped nothing (idle, or that run is over). */
export const stop = async (runId?: RunId): Promise<RouteSuccess<"POST /stop">["stopped"]> =>
  (await req("POST /stop", { query: { runId } })).stopped
/** Reads an SSE response into `emit` until it ends or is closed; a 204 is nothing to read. */
export const listen = (
  open: (signal: AbortSignal) => Promise<Response>,
  emit: (e: Wire) => void = apply,
  ends: Ends = {},
): (() => void) => {
  const ac = new AbortController()
  let opened = false
  let broken = false // the transport failed: the request, or a read of the open stream
  let heard = false
  let finished = false // a confirmed end or a terminal error
  let streamError: string | undefined
  const closed = () => {
    if (!opened) return
    opened = false
    registry.update(openStreams, (count) => count - 1)
    if (finished && !ac.signal.aborted && !registry.get(openStreams)) {
      emit({ kind: "streamEnd" })
      readPlan()
    }
  }
  ac.signal.addEventListener(
    "abort",
    () => {
      closed()
      if (!finished) {
        finished = true
        ends.fail?.("aborted")
      }
    },
    { once: true },
  )
  void (async () => {
    try {
      const res = await open(ac.signal).catch((e: unknown) => {
        broken = true
        throw e
      })
      if (res.status === 204) {
        if (!ac.signal.aborted) ends.idle?.()
        return
      }
      const ended = await readStoryEvents(
        res,
        (e) => {
          if (e.kind === "run") return ends.run?.(e.runId)
          if (e.kind === "attach" && e.runId !== null) ends.run?.(e.runId)
          heard = true
          if (e.kind === "error") {
            finished = true
            streamError = e.message
          }
          emit(e)
        },
        ac.signal,
        () => {
          opened = true
          registry.update(openStreams, (count) => count + 1)
        },
        ends.lost ? () => (broken = true) : undefined,
      )
      if (ac.signal.aborted) return
      if (!ended && !finished && ends.lost) return ends.lost(heard)
      finished = true
      if (streamError !== undefined) ends.fail?.(streamError)
      else if (ended) ends.done?.()
      void fetchStories() // the open story's row: its size, its last line, its time
    } catch (e) {
      if (ac.signal.aborted || finished) return
      if ((broken || isIncompleteStream(e)) && ends.lost) return ends.lost(heard)
      finished = true
      const message = e instanceof Error ? e.message : String(e)
      const code = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : undefined
      // refused as stale, nothing ran: no failed turn to show, the sender reads the story again
      if (code !== "stale-revision") emit({ kind: "error", message, ...(code !== undefined && { code }) })
      ends.fail?.(message, code)
    } finally {
      closed()
    }
  })()
  return () => ac.abort()
}
