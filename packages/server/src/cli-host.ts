import type { AgentDelta, ResolvedAgent, InstructionProjection } from "@effect-tavern/runtime/src/agents/index.ts"
// Only the operations the terminal uses, written once against a Wire (wire.ts): the library this command opened, called
// in-process, or a running tavern over the network (reach.ts picks). All JSON endpoints are derived from the shared
// `TavernApi` contract via `HttpApiClient.makeWith` over a `Wire`-backed `HttpClient`.
import type { ExternalMcpPayload, ExternalMcpServer } from "@effect-tavern/runtime/src/external-mcp.ts"
import {
  type AgentsWritten,
  type AgentWrite,
  type ApiPayload,
  type StopResult,
  TavernApi,
  type TimelineSnapshot,
} from "@effect-tavern/runtime/src/api.ts"
import {
  CardId,
  type NodeId,
  type PackId,
  type RunId,
  type StoryId,
  StoredPackId,
  StoredPersonaId,
} from "@effect-tavern/runtime/src/ids.ts"
import type { ReadSource } from "@effect-tavern/runtime/src/bundle.ts"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import type { PipelinePolicy } from "@effect-tavern/runtime/src/plan.ts"
import type { WindowBudget, WindowSetting } from "@effect-tavern/runtime/src/budget.ts"
import type { CardRow, CardView, DepotRow, DepotView, Listing, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import type { ActiveContextView, Attach, NoteText, TurnDetail } from "@effect-tavern/runtime/src/projection.ts"
import type { WireCommand } from "@effect-tavern/runtime/src/session-command.ts"
import type { DraftView, OpenedDraft } from "@effect-tavern/runtime/src/catalog/drafts.ts"
import type { CardDraft } from "@effect-tavern/runtime/src/catalog/writes.ts"
import type { ReceiptView } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import { readTurnEvents } from "@effect-tavern/runtime/src/sse.ts"
import { Cause, Effect } from "effect"
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { Answered } from "./errors.ts"
import type { Library, PublicEvent } from "./library.ts"
import { chatsHost, type ChatsHost } from "./cli-host-chats.ts"
import type { Wire } from "./wire.ts"
export { Answered } from "./errors.ts"

export type CliEvent = PublicEvent | Attach
type Emit = (event: CliEvent) => void
export interface CliHost {
  agents: {
    list(): Promise<readonly ResolvedAgent[]>
    get(id: string): Promise<ResolvedAgent>
    set(id: string, delta: AgentDelta, rev: string): Promise<AgentsWritten>
    /** Many roles in one step, each held to its revision: all of them or none (`POST /agents/batch`). */
    setAll(writes: readonly (AgentWrite & { readonly rev: string })[]): Promise<AgentsWritten>
    instructions(id: string, work?: string): Promise<InstructionProjection>
  }
  externalMcp: {
    list(): Promise<readonly ExternalMcpServer[]>
    put(id: string, payload: ExternalMcpPayload): Promise<ExternalMcpServer>
    refresh(id: string): Promise<ExternalMcpServer>
    remove(id: string): Promise<readonly ExternalMcpServer[]>
  }
  author: Library["author"]
  /** A card file's text, or a card .zip's bytes, onto the shelf over the card of that id when there is one: the
   *  author's own loop. The bytes are the bundle itself: the host never reads a path of this machine. */
  install(body: string | Uint8Array): Promise<CardRow>
  /** In-process direct install from a local `ReadSource` (no .zip repacking, no 512 MiB HTTP ceiling). */
  installSource?(source: ReadSource): Promise<CardRow>
  /** The same for one card at its own https link, read by the host. */
  link(url: string): Promise<CardRow>
  cards(): Promise<readonly CardRow[]>
  remove(card: string): Promise<void>
  /** The card as a card file's text. */
  source(card: string): Promise<string>
  /** The card as the host hands it back (`GET /cards/:id/export`): a .zip when it carries files of its own, else its text. */
  exportCard(card: string): Promise<{ zip: Uint8Array } | { text: string }>
  packs: {
    list(): Promise<readonly (Layer & { default?: true })[]>
    put(id: string, pack: Omit<Layer, "id"> & { default?: boolean }): Promise<readonly (Layer & { default?: true })[]>
    remove(id: string): Promise<readonly (Layer & { default?: true })[]>
  }
  depots: {
    list(): Promise<readonly DepotRow[]>
    /** A directory only where the CLI opens the library itself: a server takes https alone. */
    add(location: string): Promise<DepotRow>
    view(id: string): Promise<DepotView>
    pull(id: string, entry: string, replace: boolean): Promise<CardRow>
    remove(id: string): Promise<void>
  }
  list(): Promise<Listing["stories"]>
  create(card: string): Promise<StoryId>
  /** Wear a library persona with this name on a single story. */
  wearName(story: StoryId, user: string): Promise<void>
  /** Set a story's stage policy whole (`null` clears it: every stage follows the card). */
  setPolicy(id: StoryId, policy: PipelinePolicy | null): Promise<StoryRow>
  /** The roles that make a story's media by themselves after a turn (`null`: the card's). */
  setStoryMedia(id: StoryId, roles: readonly string[] | null): Promise<StoryRow>
  /** The player's own row on a card, and the roles it has make media in every story of it that says none itself. */
  local(card: string): Promise<Local>
  setCardMedia(card: string, roles: readonly string[]): Promise<Local>
  /** The writing pack a story uses (`null`: none). */
  setPack(id: StoryId, pack: PackId | null): Promise<StoryRow>
  /** The install's recent transcript budget, every story's (a story's window rides its view, `card`). */
  budget(): Promise<WindowBudget>
  /** The install's ceiling (`undefined`: the default), over the budget `rev` names (runtime budget.ts `budgetRevision`). */
  setBudget(budget: WindowSetting | undefined, rev: string): Promise<WindowBudget>
  drop(id: StoryId): Promise<void>
  export(id: StoryId, format: "md" | "json"): Promise<string>
  /** A story's log as `GET /nodes` answers it, with the revision it stands at. */
  timeline(id: StoryId): Promise<TimelineSnapshot>
  context(id: StoryId, node: NodeId | null): Promise<ActiveContextView>
  detail(id: StoryId, node: NodeId): Promise<TurnDetail>
  trace(id: StoryId, node: NodeId): Promise<unknown>
  note(id: StoryId, node: NodeId, key: string): Promise<NoteText>
  /** The story's card as a client draws it (`GET /card`): its channel, the products the merge declares. */
  card(id: StoryId): Promise<CardView>
  /** One command as any caller sends it (`POST /`). */
  submit(id: StoryId, action: WireCommand, emit: Emit): Promise<void>
  attach(id: StoryId, emit: Emit): Promise<void>
  /** Stops the run named, or whatever runs now when none is (`POST /stop`). */
  stop(id: StoryId, runId?: RunId): Promise<StopResult>
  /** A capability's door (`POST /capabilities/<name>`) on `input`, the JSON body as given; `query` names a model
   *  for its calls. The response is the door's: JSON, or SSE for one that streams. */
  capability(name: string, input: string, query: Readonly<Record<string, string>>): Promise<Response>
  /** The receipts the catalog's writes left (`GET /receipts`): a conversation's, a target's (`kind/id`), or all. */
  receipts(query: { conversation?: string; target?: string }): Promise<{ readonly receipts: readonly ReceiptView[] }>
  /** A write undone by its receipt (`POST /receipts/:id/undo`). */
  undo(id: string): Promise<ReceiptView>
  drafts(query: { conversation?: string }): Promise<{ readonly drafts: readonly CardDraft[] }>
  draft(id: string): Promise<DraftView>
  openDraft(id: string): Promise<OpenedDraft>
  discardDraft(id: string): Promise<{ readonly ok: true }>
  /** The free chats (cli-host-chats.ts). */
  chats: ChatsHost
  /** Awaits in-process background motifs/dream tasks before exiting a CLI play run. */
  drain?(timeoutMs?: number): Promise<void>
  close(): void | Promise<void>
}

// SSE frames may be split at any byte; the shared decoder preserves split UTF-8 characters and rejects truncated frames.
export const readEvents = async (response: Response, emit: Emit): Promise<void> => {
  if (response.status === 204) return
  if (!response.body) throw new Error("missing event stream")
  await readTurnEvents<CliEvent>(response.body, emit)
}

/** The tavern's own `{message, code}`; anything else (a proxy's page, an older server's text) is its status alone, never
 *  the raw body. */
const answered = async (response: Response) => {
  const text = await response.text()
  try {
    const body = JSON.parse(text) as { message?: unknown; code?: unknown; host?: unknown; revision?: unknown }
    if (typeof body.message === "string")
      return new Answered({
        status: response.status,
        message: body.message || `HTTP ${response.status}`,
        code: typeof body.code === "string" ? body.code : undefined,
        host: typeof body.host === "string" ? body.host : undefined,
        revision: typeof body.revision === "string" ? body.revision : undefined,
      })
  } catch {}
  return new Answered({ status: response.status, message: `HTTP ${response.status}` })
}

const wireHttpClient = (wire: Wire) =>
  HttpClient.make((req, url) =>
    Effect.tryPromise({
      try: async () => {
        const body =
          req.body._tag === "Uint8Array"
            ? (req.body.body as BodyInit)
            : req.body._tag === "Raw"
              ? (req.body.body as BodyInit)
              : undefined
        const response = await wire(
          new Request(url, {
            method: req.method,
            headers: new Headers(req.headers),
            ...(body !== undefined && req.method !== "GET" && req.method !== "HEAD" ? { body } : {}),
          }),
        )
        if (!response.ok) throw await answered(response)
        return HttpClientResponse.fromWeb(req, response)
      },
      catch: (cause) =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request: req, cause }),
        }),
    }),
  )

const runApi = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromiseExit(effect).then((exit) => {
    if (exit._tag === "Success") return exit.value
    const err = Cause.squash(exit.cause)
    if (HttpClientError.isHttpClientError(err) && err.reason.cause !== undefined) throw err.reason.cause
    throw err
  })

/** The terminal's operations over a tavern's API (serve.ts `handle`, or `over` its address + /api). `close` is the
 *  caller's to add: an in-process library is closed by whoever opened it. */
export const host = (wire: Wire): CliHost => {
  const api = Effect.runSync(
    HttpApiClient.makeWith(TavernApi, { httpClient: wireHttpClient(wire), baseUrl: "http://tavern" }),
  )
  const rawRequest = async (
    path: string,
    method = "GET",
    body?: unknown,
    story?: StoryId,
    text?: string | Uint8Array,
  ) => {
    const response = await wire(
      new Request(`http://tavern${path}`, {
        method,
        headers: {
          "content-type":
            text === undefined ? "application/json" : typeof text === "string" ? "application/yaml" : "application/zip",
          ...(story === undefined ? {} : { "x-tavern-story": String(story) }),
        },
        ...(text !== undefined ? { body: text as BodyInit } : body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
    if (!response.ok) throw await answered(response)
    return response
  }
  const storyHeader = (id: StoryId) => ({ "x-tavern-story": String(id) })
  return {
    author: {
      compile: (input) =>
        runApi(api.author.compile({ payload: input as ApiPayload<"author", "compile"> })) as ReturnType<
          Library["author"]["compile"]
        >,
      sort: (input) =>
        runApi(api.author.sort({ payload: input as ApiPayload<"author", "sort"> })) as ReturnType<
          Library["author"]["sort"]
        >,
      review: (input) =>
        runApi(api.author.review({ payload: input as ApiPayload<"author", "review"> })) as ReturnType<
          Library["author"]["review"]
        >,
    },
    install: async (body) =>
      ((await (await rawRequest("/cards?replace=1", "POST", undefined, undefined, body)).json()) as { card: CardRow })
        .card,
    link: async (url) => (await runApi(api.cards.link({ payload: { url, replace: true } }))).card,
    cards: () => runApi(api.cards.list()),
    remove: async (card) => {
      await runApi(api.cards.remove({ params: { id: card } }))
    },
    source: async (card) => (await rawRequest(`/cards/${encodeURIComponent(card)}/export.yaml`)).text(),
    exportCard: async (card) => {
      const response = await rawRequest(`/cards/${encodeURIComponent(card)}/export`)
      return /^application\/zip\b/i.test(response.headers.get("content-type") ?? "")
        ? { zip: new Uint8Array(await response.arrayBuffer()) }
        : { text: await response.text() }
    },
    agents: {
      list: () => runApi(api.settings.agents()),
      get: (id) => runApi(api.settings.agent({ params: { id } })),
      set: (id, delta, rev) => runApi(api.settings.setAgent({ params: { id }, payload: { delta, rev } })),
      setAll: (writes) => runApi(api.settings.setAgents({ payload: { writes } })),
      instructions: (id, work) => runApi(api.settings.instructions({ params: { id }, query: work ? { work } : {} })),
    },
    externalMcp: {
      list: () => runApi(api.externalMcp.list()),
      put: (id, payload) => runApi(api.externalMcp.put({ params: { id }, payload })),
      remove: (id) => runApi(api.externalMcp.remove({ params: { id } })),
      refresh: (id) => runApi(api.externalMcp.refresh({ params: { id } })),
    },
    packs: {
      list: () => runApi(api.packs.list()) as Promise<readonly (Layer & { default?: true })[]>,
      put: (id, pack) =>
        runApi(api.packs.put({ params: { id }, payload: pack })) as Promise<readonly (Layer & { default?: true })[]>,
      remove: (id) => runApi(api.packs.remove({ params: { id } })) as Promise<readonly (Layer & { default?: true })[]>,
    },
    depots: {
      list: () => runApi(api.depots.list()),
      add: async (location) => {
        const rows = await runApi(api.depots.add({ payload: { location } }))
        return rows.find((d) => d.location === location.trim())!
      },
      view: (id) => runApi(api.depots.view({ params: { id } })),
      pull: async (id, entry, replace) =>
        (await runApi(api.depots.pull({ params: { id }, payload: { entry: CardId.make(entry), replace } }))).card,
      remove: async (id) => {
        await runApi(api.depots.remove({ params: { id } }))
      },
    },
    list: async () => (await runApi(api.stories.list({ headers: {} }))).stories,
    create: async (card) =>
      (await runApi(api.stories.create({ headers: {}, payload: { card: CardId.make(card) } }))).current!,
    wearName: async (story, name) => {
      const personas = await runApi(api.personas.list())
      const existing = personas.find((p) => p.name === name && p.text === "")
      const id = existing?.id ?? crypto.randomUUID()
      if (!existing) await runApi(api.personas.put({ params: { id }, payload: { name, text: "" } }))
      await runApi(api.stories.patch({ params: { id: String(story) }, payload: { persona: StoredPersonaId.make(id) } }))
    },
    setPolicy: async (id, policy) =>
      (await runApi(api.stories.patch({ params: { id: String(id) }, payload: { policy } }))).story,
    setStoryMedia: async (id, mediaAgents) =>
      (await runApi(api.stories.patch({ params: { id: String(id) }, payload: { mediaAgents } }))).story,
    local: (card) => runApi(api.cards.local({ params: { id: card } })),
    setCardMedia: async (card, mediaAgents) => {
      // the route writes the row's own fields whole: the player's tags and persona go back as they are
      const { tags, persona } = await runApi(api.cards.local({ params: { id: card } }))
      const payload = { mediaAgents, ...(tags && { tags }), ...(persona !== undefined && { persona }) }
      return runApi(api.cards.setLocal({ params: { id: card }, payload }))
    },
    setPack: async (id, pack) =>
      (
        await runApi(
          api.stories.patch({
            params: { id: String(id) },
            payload: { pack: pack === null ? null : StoredPackId.make(pack) },
          }),
        )
      ).story,
    budget: () => runApi(api.settings.budget()),
    setBudget: (budget, rev) => runApi(api.settings.setBudget({ payload: { ...(budget && { budget }), rev } })),
    drop: async (id) => {
      await runApi(api.stories.remove({ params: { id: String(id) }, headers: {} }))
    },
    export: async (id, format) => (await rawRequest(`/stories/${id}/export.${format}`)).text(),
    timeline: (id) => runApi(api.story.nodes({ headers: storyHeader(id), query: {} })),
    context: (id, node) =>
      runApi(api.story.context({ headers: storyHeader(id), query: { node: String(node ?? "root") } })),
    detail: (id, node) => runApi(api.story.nodeDetail({ headers: storyHeader(id), params: { id: String(node) } })),
    trace: (id, node) => runApi(api.story.nodeTrace({ headers: storyHeader(id), params: { id: String(node) } })),
    note: (id, node, key) =>
      runApi(api.story.nodeNote({ headers: storyHeader(id), params: { id: String(node) }, query: { key } })),
    card: (id) => runApi(api.story.card({ headers: storyHeader(id) })),
    capability: async (name, input, query) => {
      const response = await wire(
        new Request(`http://tavern/capabilities/${name}?${new URLSearchParams(query)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: input,
        }),
      )
      if (!response.ok) throw await answered(response)
      return response
    },
    drafts: (query) => runApi(api.writes.drafts({ query })),
    draft: (id) => runApi(api.writes.draft({ params: { id } })),
    openDraft: (id) => runApi(api.writes.openDraft({ params: { id } })),
    discardDraft: (id) => runApi(api.writes.discardDraft({ params: { id } })),
    receipts: (query) => runApi(api.writes.receipts({ query })),
    undo: (id) => runApi(api.writes.undo({ params: { id } })),
    submit: async (id, action, emit) => readEvents(await rawRequest("/", "POST", action, id), emit),
    attach: async (id, emit) => readEvents(await rawRequest("/turn", "GET", undefined, id), emit),
    stop: (id, runId) =>
      runApi(api.story.stop({ headers: storyHeader(id), query: runId === undefined ? {} : { runId } })),
    chats: chatsHost({ api, run: runApi, raw: (path, method, body) => rawRequest(path, method, body) }),
    close: () => {},
  }
}
