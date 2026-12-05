import type {
  ApiPayload,
  ApiSuccess,
  CheckpointStatus,
  NodeDropChange as Change,
  TimelineSnapshot,
} from "@effect-tavern/runtime/src/api.ts"
import type { CardId, NodeId, PackId, PersonaId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Listing } from "@effect-tavern/runtime/src/library.ts"
export type { CheckpointStatus }
export type { Listing } from "@effect-tavern/runtime/src/library.ts"
import { host, runHostSave, saveFile } from "./host.ts"
import { t } from "./i18n.ts"
import { responseError, responseValue } from "./response.ts"
import type { ListedModel as Listed } from "@effect-tavern/provider/src/providers.ts"
import { readCache } from "./read-cache.ts"
import { make } from "./atom.ts"
import { createStageSync, tierOf } from "./stage-sync.ts"
import type { ActiveContextView, TurnDetail } from "@effect-tavern/runtime/src/projection.ts"
// The seam to packages/server: `GET /card`, `GET /nodes` (nodes and head) and the library (`/stories`, `/personas`,
// `/locals`, `/cards/<id>/local`) are the snapshot, `POST /` is one action whose events come back as SSE. A story call (open, new, delete)
// answers the listing with the story to be on (`current`, none on an empty library): the client names it on every
// request after, and pages.ts lands on it (timeline cleared, the unified draft restored; a delete that leaves the open
// story open only replaces the listing). A new story is of a card (`POST /stories {card}`); a card's page is readable
// before any story of it (`GET /cards/<id>`). The manager's search (`GET /stories/search`) and the exports
// (`/stories/<id>/export.md|json`, plain links the browser downloads) are the manager's (stories.ts, side.tsx).
// `DELETE /nodes/<id>` drops a node and everything under it (the reply is the Change): the Timeline's branch delete.
// The turn is the server's, not the response's: closing a stream only stops reading it. `POST /stop` is the stop
// (before the first character the turn is withdrawn, after it the prose halts and the node comes down the same
// stream); `GET /turn` picks up the turn in flight on a story the client lands on (204 when there is none).
import type { DecisionConfig, DecisionProbe } from "@effect-tavern/provider/src/decision.ts"
import type { Probe, Provider, SecretView } from "@effect-tavern/provider/src/providers.ts"
import type { Card, State } from "@effect-tavern/runtime/src/card.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import type { Input } from "@effect-tavern/runtime/src/journal.ts"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { Action } from "@effect-tavern/runtime/src/session.ts"
import type {
  CheckpointConflict,
  CheckpointKind,
  CheckpointMutation,
  CheckpointStanding,
} from "@effect-tavern/runtime/src/storage.ts"
import type { Call } from "./inspect.ts"
import type { Hit } from "./stories.ts"
import {
  apply,
  updateTimeline,
  openStreams,
  card,
  cards,
  depots,
  type DepotRow,
  type DepotView,
  hats,
  locals,
  log,
  names,
  packs,
  type Persona,
  personas,
  providers,
  registry,
  routing,
  secrets,
  decision,
  defaultProxy,
  stories,
  type CardView,
  type ShelfCard,
  type Routing,
  type Wire,
  activeOf,
  tabs,
  type Tab,
} from "./store.ts"

const base = "/api"
/** Every request names the story this client is on (`x-tavern-story`): the server keeps no open story, so two tabs on
 *  two stories never move each other. Before the listing arrives, or with no story at all, it names none: the
 *  install's routes answer, a story's are a 404. */
const call = (url: string, init: RequestInit = {}): Promise<Response> => {
  const id = registry.get(stories)?.current
  if (id == null) return fetch(url, init)
  const headers = new Headers(init.headers)
  headers.set("x-tavern-story", String(id))
  return fetch(url, { ...init, headers })
}
/** A body or its {error}: a non-2xx answer throws the server's reason. */
const got = async <T>(res: Promise<Response>): Promise<T> => responseValue<T>(await res)

const contextVersion = make((get) => [get(log), get(card)])
const contexts = readCache<ActiveContextView>(1)
const details = readCache<TurnDetail>(8)
const traces = readCache<readonly Call[]>(1)
// Include story identity even when two stories use the same numeric node id.
const readKey = (node: NodeId | null) => `${registry.get(stories)?.current}/${node}`
export const fetchContext = (node: NodeId | null): Promise<ApiSuccess<"story", "context">> =>
  contexts(readKey(node), registry.get(contextVersion), () => got(call(`${base}/context?node=${node ?? "root"}`)))
export const fetchDetail = (node: NodeId): Promise<ApiSuccess<"story", "nodeDetail">> =>
  details(readKey(node), registry.get(log), () => got(call(`${base}/nodes/${node}/detail`)))
export const fetchTrace = (node: NodeId): Promise<readonly Call[]> =>
  traces(readKey(node), registry.get(log), () => got(call(`${base}/nodes/${node}/trace`)))

export const fetchNodes = async (): Promise<void> => {
  const story = registry.get(stories)?.current
  const landed = stage.nodesRead()
  const snapshot = await got<TimelineSnapshot>(call(`${base}/nodes`))
  if (registry.get(stories)?.current === story) {
    registry.set(log, L.of(snapshot))
    landed()
  }
}
/** Read-only timeline snapshot for any story by id (used by Prompt Tree story-branch mode without switching active story). */
export const fetchStoryNodes = (storyId: StoryId, signal?: AbortSignal): Promise<TimelineSnapshot> =>
  got<TimelineSnapshot>(fetch(`${base}/nodes`, { headers: { "x-tavern-story": String(storyId) }, signal }))

/** What the director and the lookup are assumed to have done: a preview runs neither. */
type PreviewAssumed = {
  assumedReads?: readonly string[]
  assumedMust?: readonly string[]
  assumedMay?: readonly string[]
  assumedTone?: string
}

/** The body of `POST /preview`: one of three nesting facets, the template alone, a card at an opening, or a story's
 *  node (`nodeId` absent: the story's head; null: before its first turn). */
export type PreviewRequest = { hatId?: string | null; candidateHat?: Hat; input?: Input } & (
  | { facet: "hat" }
  | ({
      facet: "card"
      cardId?: string
      candidateCard?: Card
      greetingIndex?: number | null
      fields?: State
      events?: readonly string[]
    } & PreviewAssumed)
  | ({ facet: "story"; storyId: StoryId; nodeId?: NodeId | null } & PreviewAssumed)
)

/** Read-only Prompt Tree Stage 1 (`narrate`) preview: zero LLM calls, zero DB writes. It reads the sum of every asset
 *  and the routing, so it is sent once the writes already on their way have landed: an editor left with Back saves as
 *  it goes, and the preview it returns to must not read what was there before. */
export const fetchPreview = async (
  body: PreviewRequest,
  signal?: AbortSignal,
): Promise<ApiSuccess<"author", "preview">> => {
  await writesLanded()
  return got<ApiSuccess<"author", "preview">>(call(`${base}/preview`, { ...json("POST", body), signal }))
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
const readCardAt = async (url: string, current: () => boolean): Promise<void> => {
  const request = ++cardRead
  const landed = stage.cardRead()
  const view = await got<CardView>(call(url))
  if (request === cardRead && current()) {
    registry.set(card, view)
    registry.update(locals, (m) => (sameLocal(m[view.id], view.local) ? m : { ...m, [view.id]: view.local }))
    landed()
  }
}
export const fetchCard = (current: () => boolean = () => true): Promise<void> => readCardAt(`${base}/card`, current)
/** A card's page by id, no story needed: where an empty library lands. */
export const fetchCardOf = (id: string, current: () => boolean = () => true): Promise<void> =>
  readCardAt(`${base}/cards/${encodeURIComponent(id)}`, current)
export const dropNodes = async (id: NodeId): Promise<void> => {
  const c = await got<Change>(call(`${base}/nodes/${id}`, { method: "DELETE" }))
  updateTimeline(c)
  await fetchStories() // the head moved: the row's last line and size follow
}
/** A listing read or answered by a write keeps the client's own `current`: to a request that names no story (a tab on
 *  a card's page) the server names its newest, and which story the client is on is its tabs' (tabs.ts). The first
 *  listing, at boot, is taken as given. */
const keep = (l: Listing): void => registry.update(stories, (prev) => (prev ? { ...l, current: prev.current } : l))
export const fetchStories = async (): Promise<void> => keep(await got(call(`${base}/stories`)))
export const fetchPersonas = async (): Promise<void> => registry.set(personas, await got(call(`${base}/personas`)))
/** The card page and its tools edit preferences for the next opening, even when Begin reuses a zero-node story. */
export const onCardPage = (t: Tab): boolean => t.page === "card" || t.under.includes("card")
export const fetchTabCard = async (t: Tab, valid: () => boolean): Promise<void> => {
  if (t.card === null) return
  const own = registry.get(stories)?.stories.find((s) => s.id === t.story)?.card === t.card
  await (own && !onCardPage(t) ? fetchCard(valid) : fetchCardOf(t.card, valid))
}
const activeTab = () => activeOf(registry.get(tabs))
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
export const fetchLocal = async (cardId: CardId): Promise<Local> => {
  const l = await got<Local>(call(`${base}/cards/${encodeURIComponent(cardId)}/local`))
  registry.update(locals, (m) => ({ ...m, [cardId]: l }))
  return l
}
/** The player's row on every card on the shelf, in one answer (`GET /locals`): in the app each request ends in
 *  synchronous calls to the host's SQLite on the page's own thread, and a request a card is what a cold start cannot
 *  afford (#226). The answer is the whole map: a card gone from the shelf is gone from it. */
export const fetchLocals = async (): Promise<void> =>
  registry.set(locals, await got<Record<string, Local>>(call(`${base}/locals`)))

const listing = (res: Promise<Response>) => got<Listing>(res)
// The story calls answer the listing with the story to be on; what the client does with it is pages.ts's (`land`).
export const openStory = (id: StoryId): Promise<Listing> =>
  listing(call(`${base}/stories/${id}`, json("PUT", { open: true } satisfies ApiPayload<"stories", "update">)))
export const newStory = (card: CardId): Promise<Listing> =>
  listing(call(`${base}/stories`, { method: "POST", body: JSON.stringify({ card }) }))
export const deleteStory = (id: StoryId): Promise<Listing> =>
  listing(call(`${base}/stories/${id}`, { method: "DELETE" }))
/** The cleanup: several at once (`DELETE /stories` with the ids), one listing back. */
export const deleteStories = (ids: readonly StoryId[]): Promise<Listing> =>
  listing(call(`${base}/stories`, { method: "DELETE", body: JSON.stringify({ ids }) }))
/** One story's own metadata (`PATCH /stories/:id`): its row comes back alone and takes that row's place in the
 *  listing; no other row moves. Each goes out once the story writes before it have answered, so an older row never
 *  lands over a newer one, and a read after `writesLanded` sees it. */
const patchStory = (id: StoryId, change: ApiPayload<"stories", "patch">): Promise<void> =>
  writes.story.run(String(id), async () => {
    const { story } = await got<ApiSuccess<"stories", "patch">>(call(`${base}/stories/${id}`, json("PATCH", change)))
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
/** The manager's search: the stories whose turns hold `q`, as hits by story (stories.ts `Hit`). */
export const searchStories = (q: string): Promise<Hit[]> =>
  got<Hit[]>(call(`${base}/stories/search?q=${encodeURIComponent(q)}`))
/** Where a story's export is: a link the browser downloads (the server names the file by the title). */
export const exportUrl = (id: StoryId, ext: "md" | "json"): string => `${base}/stories/${id}/export.${ext}`
const at = (id: string) => `${base}/personas/${encodeURIComponent(id)}`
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
      registry.set(personas, await got(call(at(id), json("PUT", body))))
    }),
  )
export const deletePersona = (id: string): Promise<void> =>
  stage.wrote(
    (async () => {
      registry.set(personas, await got(call(at(id), { method: "DELETE" })))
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
  endpoint: "" | "/pack" | "/names",
  bodyOf: (row: Local) => Pick<Local, "pack" | "names"> | LocalMetadata,
  { reports = true }: { reports?: boolean } = {},
): Promise<void> => {
  const write = writes.local.run(cardId, async () => {
    const current = registry.get(locals)[cardId] ??
      (registry.get(card)?.id === cardId ? registry.get(card)?.local : undefined) ?? {
        id: "local",
        name: cardId,
        card: cardId,
      }
    const saved = await got<Local>(
      call(`${base}/cards/${encodeURIComponent(cardId)}/local${endpoint}`, json("PUT", bodyOf(current))),
    )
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
    "",
    (row) => {
      const { persona, tags } = edit(row)
      return { persona, tags }
    },
    { reports },
  )
export const pickLocalPack = (card: CardId, pack?: PackId | null, reuseStory?: StoryId): Promise<void> =>
  writeLocal(card, "/pack", () => ({ pack, reuseStory })).then(() =>
    reuseStory === undefined ? undefined : fetchStories(),
  )
export const putLocalNames = (card: CardId, edit: (row: Local) => Local) =>
  writeLocal(card, "/names", (row) => ({ names: edit(row).names ?? {} }))
/** At Begin a reused empty story takes the same current card preference as a newly created story. */
export const useCardPack = async (id: StoryId) =>
  keep(await got(call(`${base}/stories/${id}`, json("PUT", { useCardPack: true }))))
export const pickStoryPack = (id: StoryId, pack: PackId | null): Promise<void> => stage.wrote(patchStory(id, { pack }))

// The settings (/providers, /secrets, /routing, /hats): each write answers the list it changed, which replaces the
// atom; nothing is optimistic. A key goes up once (POST /secrets) and comes back as a hint only;
// the eye and copy read one value on purpose (secretValue).
const json = (method: string, v: unknown) => ({ method, body: JSON.stringify(v) })
const enc = encodeURIComponent
export const fetchCards = async (): Promise<void> => registry.set(cards, await got(call(`${base}/cards`)))
// The shelf and the card libraries (server shelf.ts, depot.ts). A card arrives as a file's text or from a library; both
// answer the shelf with the card's row, and both refuse an id already there (`card-exists`) until asked with `replace`.
// The card under the page may be the one replaced, so its view is read again.
const shelved = (res: Promise<Response>): Promise<ShelfCard> =>
  stage.wrote(
    got<ApiSuccess<"cards", "create">>(res).then(({ card: row, cards: list }) => {
      registry.set(cards, list)
      return row
    }),
  )
export const importCard = (text: string, replace = false): Promise<ShelfCard> =>
  shelved(call(`${base}/cards${replace ? "?replace=1" : ""}`, { method: "POST", body: text }))
/** One card at its own https link: the server reads it once and it goes through the same gate as a file. */
export const importLink = (url: string, replace = false): Promise<ShelfCard> =>
  shelved(call(`${base}/cards/link`, json("POST", { url, replace } satisfies ApiPayload<"cards", "link">)))
// The workshop (server shelf.ts `create`, `whole`, `save`): a blank card, the card whole with its revision, and the
// card written whole from that revision. There is no copy beside the card, so a save is the card from then on; it
// answers the shelf like any other arrival, and the revision the next save is written from. `last` is a save on the
// way out of the window: sent `keepalive`, so it outlives the page, where the body is small enough to be allowed to.
export const newCard = (title: string): Promise<ShelfCard> =>
  shelved(call(`${base}/cards/new`, json("POST", { title } satisfies ApiPayload<"cards", "create">)))
/** Ensures the built-in free-chat blank card exists on the shelf (idempotent, lazy on first home send). */
export const ensureFreeChat = (title?: string): Promise<ShelfCard> =>
  shelved(
    call(`${base}/cards/free-chat`, json("POST", (title ? { title } : {}) satisfies ApiPayload<"cards", "freeChat">)),
  )
export const wholeCard = (id: string): Promise<ApiSuccess<"cards", "whole">> =>
  got(call(`${base}/cards/${enc(id)}/whole`))
const KEEPALIVE = 60_000 // a browser's ceiling on keepalive bodies is 64 KiB, all such requests together
export const saveCard = (card: Card, rev: string, last = false): Promise<string> => {
  const init = json("PUT", { card, rev } satisfies ApiPayload<"cards", "saveWhole">)
  return stage.wrote(
    got<ApiSuccess<"cards", "saveWhole">>(
      call(`${base}/cards/${enc(card.id)}/whole`, {
        ...init,
        ...(last && new Blob([init.body]).size < KEEPALIVE && { keepalive: true }),
      }),
    ).then((answer) => {
      registry.set(cards, answer.cards)
      return answer.rev
    }),
  )
}
/** Gone from the shelf, together with its stories and local row. pages.ts `removeCard` cleans up open tabs. */
export const removeCard = async (id: string): Promise<void> => {
  registry.set(cards, await got(call(`${base}/cards/${enc(id)}`, { method: "DELETE" })))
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
/** Where a card downloads from as a file: a plain link, the browser's own download. */
export const cardFile = (id: string): string => `${base}/cards/${enc(id)}/export.yaml`

// A file the page made (a pack, the lexicon), saved: the host seam's (host.ts), where the browser downloads it and
// the app's host has the player pick the place.
export { saveFile }
/** Fetches `href` and hands its bytes and `content-disposition` filename to the standalone host's native save dialog. */
export const downloadHref = (href: string): Promise<boolean> =>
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
/** A download link's click (`cardFile`, `exportUrl`): the browser's own download (returns `undefined`), or in the app
 *  the file fetched, checked (`!r.ok` throws `responseError` before touching the save dialog) and handed to its host
 *  under the name the server's content-disposition gives it. There the answer is whether it was saved: false when
 *  the player cancelled the picker, so whatever offered the export stays as it was. */
export const onDownload = (e: MouseEvent & { currentTarget: HTMLAnchorElement }): Promise<boolean> | undefined => {
  if (!host()) return undefined
  e.preventDefault()
  return downloadHref(e.currentTarget.href)
}
export const fetchDepots = async (): Promise<void> => registry.set(depots, await got(call(`${base}/depots`)))
/** Adds a library by its address and answers the list as it now stands. */
export const addDepot = async (location: string): Promise<readonly DepotRow[]> => {
  const rows = await got<readonly DepotRow[]>(call(`${base}/depots`, json("POST", { location })))
  registry.set(depots, rows)
  return rows
}
export const removeDepot = async (id: string): Promise<void> =>
  registry.set(depots, await got(call(`${base}/depots/${enc(id)}`, { method: "DELETE" })))
/** A library's cards as they stand now, each against the shelf: read from the library on every call. */
export const viewDepot = (id: string): Promise<DepotView> => got(call(`${base}/depots/${enc(id)}`))
export const pullCard = (depot: string, entry: string, replace = false): Promise<ShelfCard> =>
  shelved(call(`${base}/depots/${enc(depot)}/pull`, json("POST", { entry, replace })))
export const fetchNames = async (): Promise<void> => registry.set(names, await got(call(`${base}/models/names`)))
export const fetchProviders = async (): Promise<void> => registry.set(providers, await got(call(`${base}/providers`)))
export const putProvider = async ({ id, ...body }: Provider): Promise<void> => {
  registry.set(providers, await got(call(`${base}/providers/${enc(id)}`, json("PUT", body))))
  await fetchRouting() // a pair on a model it no longer lists went with it
}
export const deleteProvider = async (id: string): Promise<void> => {
  registry.set(providers, await got(call(`${base}/providers/${enc(id)}`, { method: "DELETE" })))
  await fetchRouting() // the pairs on it are gone with it
}
/** A model as the service lists it (`GET /providers/<id>/models`): the format where the listing puts it off the
 *  provider's default protocol and onto an endpoint the provider has. */
export type { ListedModel as Listed } from "@effect-tavern/provider/src/providers.ts"
/** The service's own model list, each with the format it goes under when that is not the provider's default. */
export const listModels = (id: string): Promise<Listed[]> => got(call(`${base}/providers/${enc(id)}/models`))
/** The probes (provider `Probe`): with a model one request for a few tokens' answer, without one the listing from
 *  every endpoint the provider has, one per distinct listing URL. A completed probe is one whatever it found; what
 *  throws is the provider's configuration (no key, no endpoint, a bad URL), the server's message. */
export const testProvider = (id: string, model?: string): Promise<Probe[]> =>
  got(call(`${base}/providers/${enc(id)}/test`, json("POST", model === undefined ? {} : { model })))
export const fetchSecrets = async (): Promise<void> => registry.set(secrets, await got(call(`${base}/secrets`)))
/** Without a type, the server reads it off the key (`sk-ant-oat…` is a bearer). */
export const addSecret = async (s: { name: string; type?: SecretView["type"]; value: string }): Promise<SecretView> => {
  const made = await got<SecretView>(call(`${base}/secrets`, json("POST", s)))
  await fetchSecrets()
  return made
}
export const setSecret = async (
  id: string,
  s: { name: string; type?: SecretView["type"]; value?: string }, // a value replaces the key in place, and retypes it when no type is given
): Promise<void> => registry.set(secrets, await got(call(`${base}/secrets/${enc(id)}`, json("PUT", s))))
/** The one key the server answers (GET /secrets/<id>/value): read per click for the eye or copy, kept nowhere. */
export const secretValue = async (id: string): Promise<string> =>
  (await got<ApiSuccess<"secrets", "value">>(call(`${base}/secrets/${enc(id)}/value`))).value
export const deleteSecret = async (id: string): Promise<void> =>
  registry.set(secrets, await got(call(`${base}/secrets/${enc(id)}`, { method: "DELETE" })))
export const putDefaultProxy = async (value: string | false | null): Promise<void> =>
  registry.set(defaultProxy, await got(call(`${base}/network/proxy`, json("PUT", value))))
export const fetchDecision = async (): Promise<void> => registry.set(decision, await got(call(`${base}/decision`)))
const decisionWrites = serialWrites()
export const putDecision = (edit: (saved: DecisionConfig | null) => DecisionConfig | null): Promise<void> =>
  decisionWrites.run("decision", async () => {
    const next = edit(registry.get(decision))
    if (next) registry.set(decision, await got(call(`${base}/decision`, json("PUT", next))))
  })
/** One minimal real request through the saved config (POST /decision/test); a refusal is its configuration. */
export const testDecision = async (): Promise<DecisionProbe> => {
  await decisionWrites.settle()
  return got(call(`${base}/decision/test`, { method: "POST" }))
}
export const fetchRouting = async (): Promise<void> => registry.set(routing, await got(call(`${base}/routing`)))
let routingWrite: Promise<void> = Promise.resolve()
/** Each click edits the route acknowledged by the previous write, even when several clicks arrive together. */
export const putRouting = (edit: (r: Routing) => Routing): Promise<void> =>
  (routingWrite = routingWrite
    .catch(() => {})
    .then(async () => {
      const next = edit(registry.get(routing))
      registry.set(routing, await got(call(`${base}/routing`, json("PUT", next))))
    }))
export const fetchHats = async (): Promise<void> => registry.set(hats, await got(call(`${base}/hats`)))
export const putHat = ({ id, ...body }: Hat): Promise<void> =>
  writes.hat.run(id, async () => registry.set(hats, await got(call(`${base}/hats/${enc(id)}`, json("PUT", body)))))
/** Every write still on its way, each settled (a refused one stands refused; the read after it reads what is there). */
const writesLanded = (): Promise<unknown> =>
  Promise.all([...Object.values(writes).map((w) => w.settle()), routingWrite.catch(() => {})])
export const deleteHat = async (id: string): Promise<void> => {
  registry.set(hats, await got(call(`${base}/hats/${enc(id)}`, { method: "DELETE" })))
  await fetchRouting() // any routing slot naming it is cleared with it
}
export const fetchPacks = async (): Promise<void> => registry.set(packs, await got(call(`${base}/packs`)))
export const pendingPackWrite = () => pendingAssetWrite("pack")
export const transferPackItems = (body: object): Promise<ApiSuccess<"packs", "transfer">> =>
  stage.wrote(
    got<ApiSuccess<"packs", "transfer">>(call(`${base}/pack-transfers`, json("POST", body))).then(async (result) => {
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
      registry.set(packs, await got(call(`${base}/packs/${enc(id)}`, json("PUT", body))))
    }),
  )
export const forkPack = async (id: string): Promise<Layer> => {
  await pendingPackWrite()
  const pack = await got<Layer>(
    call(`${base}/packs/${enc(id)}/fork`, json("POST", { fallbackName: t("packs.newPack") })),
  )
  await fetchPacks()
  return pack
}

export type ToggleKind = ApiPayload<"packs", "toggle">["kind"]
/** A switch on a pack or a card: each answers its own row, which replaces the one in its list. */
export const toggleAsset = (
  owner: "cards" | "packs",
  source: string,
  kind: ToggleKind,
  id: string,
  enabled: boolean,
): Promise<void> => {
  const payload = { kind, id, enabled } satisfies ApiPayload<"packs", "toggle">
  const write = () => call(`${base}/${owner}/${enc(source)}/toggle`, json("PUT", payload))
  return stage.wrote(
    owner === "packs"
      ? writes.pack.run(source, async () => {
          const { pack } = await got<ApiSuccess<"packs", "toggle">>(write())
          registry.update(packs, (list) => list.map((p) => (p.id === source ? { ...pack, default: p.default } : p)))
        })
      : writes.card.run(source, async () => {
          const { card: row } = await got<ApiSuccess<"cards", "toggle">>(write())
          registry.update(cards, (list) => list.map((c) => (c.id === source ? row : c)))
        }),
  )
}
export const deletePack = (id: string): Promise<void> =>
  stage.wrote(
    (async () => {
      registry.set(packs, await got(call(`${base}/packs/${enc(id)}`, { method: "DELETE" })))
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
  got<CheckpointStatus>(call(`${base}/checkpoints/${enc(kind)}/${enc(id)}`, { signal }))

export const mutateCheckpoint = async (
  kind: CheckpointKind,
  id: string,
  body: CheckpointMutation,
): Promise<CheckpointOutcome> => {
  const res = await call(`${base}/checkpoints/${enc(kind)}/${enc(id)}`, json("POST", body))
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
    got<string | false | null>(call(`${base}/network/proxy`)).then((value) => registry.set(defaultProxy, value)),
    fetchHats(),
    fetchPacks(),
    fetchCards().then(fetchLocals),
    fetchDepots(),
    fetchNames(),
  ])

/** A transport failure or EOF before the server's end frame calls `lost` with whether a turn event arrived.
 *  A server error also ends the turn. A 204 on attach calls `idle`. */
export interface Ends {
  lost?: (heard: boolean) => void
  idle?: () => void
}
/** Sends one action; returns what closes its stream (the turn goes on on the server). */
export const send = (action: Action, ends?: Ends): (() => void) =>
  listen((signal) => call(base, { method: "POST", body: JSON.stringify(action), signal }), apply, ends)
/** Starts an action on a specific story id without touching the active tab's slots (used when a home send finishes
 *  after the player switched tabs: once the server accepts the request, the turn runs to completion on the server). */
export const sendTo = async (storyId: StoryId, action: Action): Promise<void> => {
  const res = await fetch(base, {
    method: "POST",
    headers: { "x-tavern-story": String(storyId) },
    body: JSON.stringify(action),
  })
  if (!res.ok) throw await responseError(res)
  void res.body?.cancel().catch(() => {})
}
/** The turn in flight on this story, if any (`GET /turn`): its `attach` then its events; returns what closes it. */
export const attach = (ends?: Ends): (() => void) => listen((signal) => call(`${base}/turn`, { signal }), apply, ends)
/** The player's stop (`POST /stop`): "withdrawn" before the first character, "halted" after it, null when idle. */
export const stop = async (): Promise<ApiSuccess<"story", "stop">["stopped"]> =>
  (await got<ApiSuccess<"story", "stop">>(call(`${base}/stop`, { method: "POST" }))).stopped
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
/** Client-local SSE byte-stream decoder matching runtime/src/sse.ts without pulling Effect Schema into the bundle. */
const isIncompleteStream = (e: unknown): boolean =>
  e instanceof Error && "_tag" in e && e._tag === "tavern/IncompleteStream"

const incompleteStreamError = (): Error & { _tag: "tavern/IncompleteStream" } =>
  Object.assign(new Error("incomplete event stream"), { _tag: "tavern/IncompleteStream" as const })

const readTurnEvents = async <E>(
  body: ReadableStream<Uint8Array>,
  emit: (event: E) => void,
  signal?: AbortSignal,
): Promise<boolean> => {
  if (signal?.aborted) {
    try {
      await Promise.resolve(body.cancel()).catch(() => {})
    } catch {}
    return false
  }
  const reader = body.getReader()
  let reading = false
  let eof = false
  let cancelling: Promise<void> | undefined
  const cancel = () => {
    if (!cancelling) {
      try {
        cancelling = Promise.resolve(reader.cancel()).catch(() => {})
      } catch {
        cancelling = Promise.resolve()
      }
    }
    return cancelling
  }
  const onAbort = () => {
    if (reading) void cancel()
  }
  signal?.addEventListener("abort", onAbort, { once: true })
  const decoder = new TextDecoder()
  let buffer = ""
  let ended = false
  let event = ""
  let data: string[] = []
  const flushLines = () => {
    let end: number
    while (!signal?.aborted && (end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, "")
      buffer = buffer.slice(end + 1)
      if (!line) {
        if (event === "end") {
          ended = true
          return
        }
        if (data.length) {
          const parsed: unknown = JSON.parse(data.join("\n"))
          const value =
            event && parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
              ? { ...(parsed as Record<string, unknown>), kind: event }
              : parsed
          if (!signal?.aborted) emit(value as E)
        }
        event = ""
        data = []
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim()
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""))
      }
    }
  }
  try {
    for (;;) {
      reading = true
      const { value, done } = await reader.read()
      reading = false
      if (signal?.aborted) return false
      if (done) {
        eof = true
        break
      }
      buffer += decoder.decode(value, { stream: true })
      flushLines()
      if (ended || signal?.aborted) return ended
    }
    buffer += decoder.decode()
    flushLines()
    if (signal?.aborted) return false
    if (buffer.trim() || event || data.length) throw incompleteStreamError()
    return false
  } finally {
    reading = false
    signal?.removeEventListener("abort", onAbort)
    if (!eof) await cancel()
    reader.releaseLock()
  }
}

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
  const closed = () => {
    if (!opened) return
    opened = false
    registry.update(openStreams, (count) => count - 1)
    if (finished && !ac.signal.aborted && !registry.get(openStreams)) emit({ kind: "streamEnd" })
  }
  ac.signal.addEventListener("abort", closed, { once: true })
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
      if (!res.ok) throw await responseError(res)
      if (!res.body) throw new Error("missing event stream")
      if (ac.signal.aborted) {
        void res.body.cancel().catch(() => {})
        return
      }
      opened = true
      registry.update(openStreams, (count) => count + 1)
      const body = ends.lost ? watched(res.body, () => (broken = true)) : res.body
      const ended = await readTurnEvents<Wire>(
        body,
        (e) => {
          heard = true
          if (e.kind === "error") finished = true
          emit(e)
        },
        ac.signal,
      )
      if (ac.signal.aborted) return
      if (!ended && !finished && ends.lost) return ends.lost(heard)
      finished = true
      void fetchStories() // the open story's row: its size, its last line, its time
    } catch (e) {
      if (ac.signal.aborted || finished) return
      if ((broken || isIncompleteStream(e)) && ends.lost) return ends.lost(heard)
      finished = true
      emit({
        kind: "error",
        message: e instanceof Error ? e.message : String(e),
        ...(e instanceof Error && "code" in e && typeof e.code === "string" ? { code: e.code } : {}),
      })
    } finally {
      closed()
    }
  })()
  return () => ac.abort()
}
