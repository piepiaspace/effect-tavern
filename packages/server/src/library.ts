// Story and chat sessions share one library. Sessions read current rows and connections on each request.
import { CardId, NodeId, PackId, PersonaId, type RunId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { readInput } from "./request-input.ts"
import { InvalidRequest, NoStory } from "./errors.ts"
import type { Fetch } from "@effect-tavern/provider/src/connection.ts"
import type { CompileOptions, Model } from "@effect-tavern/provider"
import { compileViewScripts } from "@effect-tavern/runtime/src/frontend/transpile.ts"
import type { CardRow, CardView, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { author } from "./author.ts"
import { agentWrites } from "./library-agent-writes.ts"
import { transferPack } from "./pack-transfer.ts"
import { hasCardPersona, personaLabel, type Card } from "@effect-tavern/runtime/src/card.ts"
import { decodeLayer, decodeStoredLayer, type Layer, type Local, type Rows } from "@effect-tavern/runtime/src/layer.ts"
import { LocalMetadataPayload, type StoryPatchPayload } from "@effect-tavern/runtime/src/api.ts"
import type { PreparedCard } from "@effect-tavern/runtime/src/assembly.ts"
import { catalogPorts } from "./library-ports.ts"
import type { AnyOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import type { RunCodeModeEffect } from "@effect-tavern/runtime/src/sandbox/index.ts"
import type { PureInvoker } from "@effect-tavern/runtime/src/state-check.ts"
import {
  cardView,
  makeSession,
  type Phase,
  type Session,
  type Turn as Logged,
} from "@effect-tavern/runtime/src/session.ts"
import { Effect, Schema, type Stream } from "effect"
import type { Data } from "./data.ts"
import type { StoryHead, ViewRows } from "./sqlite-view.ts"
import { leasedMediaCas, memoryMediaCas, type MediaCas } from "./media-cas.ts"
import { ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import { depots, type LocalDepotProvider } from "./depot.ts"
import { openLogbook, type Logbook } from "./logbook.ts"
import { cachedNames, pull } from "./names.ts"
import { readHttpsBytes } from "./remote.ts"
import { bytesSource } from "./read-source-https.ts"
import { BUNDLE_UPLOAD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { Refused, shelf } from "./shelf.ts"
import type { Activity } from "@effect-tavern/runtime/src/library.ts"
import { Busy } from "@effect-tavern/runtime/src/run-gate.ts"
import { makeTurn, type Out, type Turn } from "@effect-tavern/runtime/src/story-turn.ts"
import { revisionClocks } from "./revisions.ts"
import { SESSIONS, sessionCache } from "./session-cache.ts"
import { connections } from "./library-connections.ts"
import { projectStoryEvents, type PublicError, type PublicEvent } from "./library-events.ts"
import { exporter } from "./library-export.ts"
import { storageLibrary } from "./library-storage.ts"
import { previewer } from "./library-preview.ts"
import { fetchedPicks, picks } from "./library-picks.ts"
import { checkpointsWire } from "./library-checkpoints.ts"
import { externalMcpRegistry } from "./external-mcp.ts"
import { chatLibrary } from "./library-chats.ts"
import { outsideOf } from "./outside-live.ts"

type StoryPatch = typeof StoryPatchPayload.Type
export type { PublicError, PublicEvent }

export const library = ({
  data,
  model: env,
  pinned = false,
  fetch: cardFetch,
  logbook = openLogbook(),
  sessionCap = SESSIONS,
  preparedBytes,
  preparePure,
  runCodeModeEffect,
  media = memoryMediaCas(),
  localDepot,
  chatOps,
}: {
  data: Data
  /** The pool of cards' bundle files (media-cas.ts): a directory for a server, the app's own, a test's memory. */
  media?: MediaCas
  /** Local directory card library backend (CLI/server hosts only; omitted in browser/WebView bundles). */
  localDepot?: LocalDepotProvider
  /** A model handed in whole, for the works that name none (`pinned`: for every one): MODEL=fake's, a test's. */
  model?: (phase: Phase, onExchange?: CompileOptions["onExchange"]) => Model
  pinned?: boolean
  fetch?: Fetch
  logbook?: Logbook
  sessionCap?: number
  preparedBytes?: number
  preparePure?: (source: string) => PureInvoker
  runCodeModeEffect?: RunCodeModeEffect
  chatOps?: readonly AnyOp[] // what a free chat's tools are drawn from: the catalog (a test adds its own)
}) => {
  const pureOpt = preparePure ? { preparePure } : undefined
  const pool = leasedMediaCas(media)
  // bytes go after the pointers: a write's GC hands what it released to the leased pool once committed
  data.media.onRelease((hashes) => void pool.deleteMany(hashes.map((h) => ObjectId.make(h))).catch(() => {}))
  const conn = connections({ data, env, pinned, sandbox: !!runCodeModeEffect })
  data.media.sweep()
  const externalMcp = externalMcpRegistry(data, pool, conn.network)
  const fetch = cardFetch ?? conn.network({})
  const liveCards = new Map<CardId, number>()
  const sessions = sessionCache<
    StoryId,
    { session: Session; turn: Turn; card: CardId; readStory: ReturnType<typeof storyRows> }
  >({
    capacity: sessionCap,
    pinned: (s) => s.turn.pinned,
    dropped: (s) => {
      s.turn.abort()
      const n = (liveCards.get(s.card) ?? 0) - 1
      if (n <= 0) liveCards.delete(s.card)
      else liveCards.set(s.card, n)
      cards.trim()
    },
  })
  const cards = shelf(data, {
    removing: (card) => {
      for (const [id, s] of sessions.entries()) {
        if (s.card !== card) continue
        s.turn.abort()
        sessions.delete(id)
      }
    },
    // a card's pipeline may have closed a dream in flight on a story of it
    updated: (card) => {
      for (const s of sessions.values()) if (s.card === card) s.turn.policyChanged()
    },
    live: (card) => liveCards.has(card),
    media: pool,
    ...(preparedBytes !== undefined && { budget: preparedBytes }),
    ...pureOpt,
  })
  const { rowsOf, resolveRows, storyRows } = picks(data)
  const localOf = (card: CardId): Local => data.locals.get(card) ?? { id: "local", name: card, card }
  /** A persona id not of the current form (one an older library stored) names a persona only when that row is here. */
  const storedOnly = (id: PersonaId | null | undefined): id is PersonaId =>
    typeof id === "string" && !Schema.is(PersonaId)(id)
  const checkPersonaReference = (id: PersonaId | null | undefined) => {
    if (storedOnly(id) && !data.personas.get(id)) throw new InvalidRequest({ message: "Invalid persona ID" })
  }
  const decodeShelf = Schema.decodeUnknownSync(LocalMetadataPayload)
  type Toggle = { kind: "entries" | "fiction" | "products" | "lexicon"; id: string; enabled: boolean }
  /** One item of a card or a pack on or off, through the card gate for a card; the owner as it now stands, also when
   *  the item already was as asked. */
  function toggle(kind: "card", id: string, change: Toggle): { ok: true; card: CardRow }
  function toggle(kind: "pack", id: string, change: Toggle): { ok: true; pack: Layer }
  function toggle(
    kind: "card" | "pack",
    id: string,
    change: Toggle,
  ): { ok: true; card: CardRow } | { ok: true; pack: Layer }
  function toggle(
    kind: "card" | "pack",
    id: string,
    change: Toggle,
  ): { ok: true; card: CardRow } | { ok: true; pack: Layer } {
    // the wire still names a theater toggle `products` (api.ts TogglePayload)
    const key =
      change.kind === "products" ? "theaters" : kind === "card" && change.kind === "entries" ? "lore" : change.kind
    const update = <O extends Card | Layer>(owner: O) => {
      const source: Partial<
        Record<typeof key, readonly { id: string; tag?: string; on?: boolean; enabled?: boolean }[]>
      > = owner
      const items = source[key]
      const target = items?.find((item) => item.id === change.id)
      if (!target || !items) throw new InvalidRequest({ message: `no ${key} item ${change.id}` })
      const flag = key === "theaters" ? "on" : "enabled"
      const exclusiveTag = kind === "pack" && key === "entries" && change.enabled ? target.tag : undefined
      let dirty = false
      const next = items.map((item) => {
        if (item === target) {
          if ((item[flag] ?? true) === change.enabled) return item
          dirty = true
          return { ...item, [flag]: change.enabled }
        }
        if (exclusiveTag && item.tag === exclusiveTag && item.enabled !== false) {
          dirty = true
          return { ...item, enabled: false }
        }
        return item
      })
      return dirty ? { ...owner, [key]: next } : owner
    }
    if (kind === "card") return { ok: true, card: cards.edit(CardId.make(id), update) }
    return data.packs.edit([id], false, ([pack]) => {
      const changed = update(pack)
      return { write: changed === pack ? [] : [changed], result: { ok: true as const, pack: changed } }
    })
  }
  /** A story's plan and window at its head (session.ts `standing`), its budget from the same view. */
  const standing = (story: StoryHead, rows: Rows, r: ViewRows): Pick<CardView, "plan" | "window" | "pipeline"> =>
    session(story.id, story).standing(rows, story.policy ?? undefined, conn.budgetIn(r.budget))
  const cardViewOf = (r: ViewRows, prepared: PreparedCard): CardView => {
    const picks = fetchedPicks(r)
    const c = prepared.card
    const local = r.local ?? { id: "local", name: c.id, card: c.id }
    const { on, picked, rows } = resolveRows(c, c.id, r.story, picks)
    const { meta, ...rest } = cardView(prepared, rows)
    const compiledViewScripts = compileViewScripts(prepared.views)
    return {
      ...meta,
      ...rest,
      ...(compiledViewScripts && { compiledViewScripts }),
      origin: r.card!.origin,
      ...(r.assets && { assets: r.assets }),
      local,
      pack: rows.pack?.id ?? null,
      persona: on.yields && hasCardPersona(c) ? null : (picked?.id ?? null),
      cardPersonaLabel: personaLabel(c.persona) || undefined,
      ...(r.story && standing(r.story, rows, r)),
      personaChoice: on.yields ? "follow" : on.id == null ? "none" : "picked",
      follows: hasCardPersona(c) ? null : picks.defaultPersona(),
    }
  }
  const row = (id: StoryId) => data.stories.get(id)
  const exists = (id: StoryId) => row(id) !== undefined
  const clocks = revisionClocks()
  // what a story's calls name upstream: stable while this library is open, new on the next (no gateway follows a story)
  const epoch = crypto.randomUUID()
  /** A story's session and its turn, opened on its first request on the story's card, the same ones after. */
  const open = (id: StoryId, pre?: StoryHead) => {
    const had = sessions.get(id)
    if (had) return had
    const r = pre ?? row(id)
    if (!r) throw new InvalidRequest({ message: `no story ${id}` })
    const cardId = cards.prepared(r.card).card.id
    const store = data.store<Logged>(id, logbook.traceLost)
    const upstream = `${epoch}-${id}`
    const readStory = storyRows(cardId, id)
    const agents = () => conn.forCard(cards.prepared(cardId).card)
    const keeper = () => agents()["builtin:worldkeeper"]
    const session = makeSession({
      // cached per configVersion: 0 SQL queries and identical Rows references when unchanged, reloads on any write
      card: () => cards.prepared(cardId),
      rows: () => readStory().rows,
      cardId,
      model: (phase, onExchange, task, agentRef) => {
        const { role, work } = conn.workAt(agents(), phase, task, agentRef)
        return conn.model(role, work, onExchange, upstream)
      },
      route: (agent, work) => conn.route(agents()[agent], work),
      agents,
      decision: (onExchange) => conn.boundDecision(onExchange, upstream),
      store,
      hat: conn.hat,
      budget: conn.budget,
      evidence: data.evidence(id),
      external: externalMcp.forRole(() => conn.externalGrants("builtin:worldkeeper", "lookup"), { story: () => id }),
      mediaTools: (agent) =>
        externalMcp.forRole(() => conn.externalGrants(agent, "media", agents()), { story: () => id }),
      storyPolicy: () => readStory().policy,
      execution: conn.execution,
      revision: clocks.of(id),
      sessionId: upstream,
      ...(runCodeModeEffect && { runCodeModeEffect }),
    })
    const title = () => {
      const r = row(id)
      return { card: r?.cardTitle ?? cards.prepared(cardId).card.title ?? cardId, story: r?.title ?? null }
    }
    // a turn's end may leave one idle session too many: it counts against the cap from then on
    const turn = makeTurn(
      session,
      logbook.turn(id, title),
      () => sessions.evict(),
      () => void conn.model(keeper(), "dream"),
    )
    const opened = { session, turn, card: cardId, readStory }
    liveCards.set(cardId, (liveCards.get(cardId) ?? 0) + 1)
    sessions.set(id, opened)
    return opened
  }
  const session = (id: StoryId, pre?: StoryHead): Session => open(id, pre).session
  const activity = (id: StoryId): Activity => sessions.peek(id)?.turn.activity ?? { busy: null }
  // Capture the session which produced the stream, even when its card is replaced before consumption.
  const events = (
    story: StoryId,
    s: Session,
    readStory: ReturnType<typeof storyRows>,
    stream: Stream.Stream<Out>,
  ): Stream.Stream<PublicEvent> =>
    projectStoryEvents({
      story,
      session: s,
      stream,
      storedRow: () => data.stories.list(undefined, story)[0],
      readStory,
      budget: conn.budget,
      activity: () => activity(story),
    })
  const bodies = (id: StoryId) => data.evidence(id).readNoteBodies
  const preview = previewer({ cards, conn, env, pureOpt, resolveRows, row, session, bodies })
  const ports = catalogPorts(cards, resolveRows, data.writes, preview, conn.roles.check, conn.providers.test)
  const currentNames = cachedNames(data)
  const sandbox = preparePure && runCodeModeEffect ? { preparePure, runCodeMode: runCodeModeEffect } : undefined
  const outside = outsideOf(data)
  const shared = { data, conn, ports, sandbox, logbook }
  const chats = chatLibrary({ externalMcp, ...shared, changes: outside.live, ops: chatOps, capacity: sessionCap })
  const eachTurn = (f: (t: Turn) => Effect.Effect<void>) =>
    Effect.suspend(() =>
      Effect.forEach([...sessions.values()], ({ turn }) => f(turn), { concurrency: "unbounded", discard: true }),
    )
  return {
    externalMcp,
    configVersion: data.configVersion,
    reportDefect: logbook.defect,
    capabilityModels: conn.capabilityModels,
    sandbox, // the code sandbox card code runs in (QuickJS, with its limits), when the host has one
    ports,
    writeBlobs: data.writes.blobs,
    chats, // the free chats (library-chats.ts), a holder each beside the stories'
    outside,
    /** The model a role's work runs on, as every session reads it on its next request. */
    model: (agent: string, work: string) => conn.model(conn.roles.get(agent), work),
    narrateModel: conn.narrateModel,
    author: author(conn.model, conn.hat, pureOpt, () => conn.agents()["builtin:author"]),
    checkpoints: checkpointsWire({ data, cards, checkedHat: conn.checkedHat }),
    session,
    abort: () => {
      for (const { turn } of sessions.values()) turn.abort()
      chats.abort()
    },
    close: eachTurn((t) => t.close).pipe(Effect.andThen(chats.close), Effect.ensuring(externalMcp.close)),
    drain: eachTurn((t) => t.drain),
    /** A story's turn in flight (runtime story-turn.ts), beside its session. */
    turn: (id: StoryId): Turn => open(id).turn,
    /** One command through the story's door (runtime story-turn.ts `start`), decoded there once. */
    submit: (id: StoryId, action: unknown) => {
      const { session, turn, readStory } = open(id)
      return events(id, session, readStory, readInput(turn.start, action, "Invalid turn action"))
    },
    attach: (id: StoryId) => {
      const { session, turn, readStory } = open(id)
      const at = turn.attach()
      return at && { ...at, events: events(id, session, readStory, at.events) }
    },
    stop: (id: StoryId, runId?: RunId) => open(id).turn.stop(runId),
    /** The media being made for a turn, given up (story-turn.ts `cancelMedia`). */
    cancelMedia: (id: StoryId, node: NodeId, agent?: string, item?: string) =>
      open(id).turn.cancelMedia(node, agent, item) ? ("halted" as const) : null,
    trace: (id: StoryId, node: NodeId) => {
      if (!session(id).log.nodes.has(node)) throw new InvalidRequest({ message: `no node ${node}` })
      return data.calls(id).get(node)
    },
    exists,
    /** Each card preference write replaces its own fields. */
    locals: {
      read: localOf,
      /** Every card on the shelf with its row, each as `read` answers it: one statement whatever the shelf holds
       *  (the app's library is a synchronous request a statement, #226). A row whose card is gone is left out. */
      all: (): Record<string, Local> => data.locals.all(),
      write: (card: CardId, value: unknown) => {
        const fields = readInput(decodeShelf, value)
        checkPersonaReference(fields.persona)
        return data.locals.edit(card, { ...fields, tags: fields.tags?.length ? fields.tags : undefined }, [
          "tags",
          "persona",
        ])
      },
      names: (card: CardId, names: NonNullable<Local["names"]>) => {
        const { user: _user, ...bindings } = names
        return data.locals.edit(card, Object.keys(bindings).length ? { names: bindings } : {}, ["names"])
      },
    },
    toggle,
    calls: (id: StoryId) => data.calls(id),
    stories: {
      /** A row: its card, the player's title or none (the client prints "New story"), the star, the turns and the last
       *  one's input, the time, and `busy`: the phase of a turn in flight, or null. A card's stories all open on the
       *  same greeting, so no line of the text tells them apart: a name the player gave does, and the last line they
       *  wrote recalls where the story stands. Every card's when `card` is absent. */
      list: (card?: string): StoryRow[] => data.stories.list(card).map((s) => ({ ...s, ...activity(s.id) })),
      /** One story's own metadata (`PATCH /stories/:id`): title (blank clears to null), star, persona (null: none;
       *  `follow`: card/default), pack and the stage policy (whole; null clears; closing dream ends one in flight).
       *  Checked whole, written in one batch, returning the row off its head. */
      patch: (id: StoryId, { title, ...change }: StoryPatch): StoryRow => {
        const next = { ...change, ...(title !== undefined && { title: title?.trim() || null }) }
        const story = data.stories.patch(id, next, storedOnly(change.persona))
        if (!story) throw new NoStory({ id })
        if (change.policy !== undefined) sessions.peek(id)?.turn.policyChanged()
        clocks.patched(id, change)
        return { ...story, ...activity(id) }
      },
      /** A new, empty story of `card`, on the persona the card is on (`personaFor`), copied: a later change of the
       *  card's pick or the install's default leaves it alone. Throws when there is no such card. */
      create: (card: CardId): StoryId => data.stories.new(card),
      /** Refused (throws) while a turn runs on the story: its writes would land on nothing. */
      del: (id: StoryId) => {
        if (!exists(id)) throw new InvalidRequest({ message: `no story ${id}` })
        if (sessions.peek(id)?.turn.busy) throw new Busy()
        data.stories.del(id)
        sessions.delete(id)
      },
      /** The batch cleanup: the card's own among `ids` go (any card's when it is absent), in one transaction, their
       *  sessions with them; another card's, a stranger's or a busy one's id is left alone. */
      delMany: (ids: readonly StoryId[], card?: string) => {
        const idle = ids.filter((id) => !sessions.peek(id)?.turn.busy)
        for (const id of data.stories.delMany(card, idle)) sessions.delete(id)
      },
      /** The stories (a card's, or every card's) that hold `q` on their head's line (data.ts `Hit`). The title is the
       *  client's to match. */
      search: (q: string, card?: string) => data.stories.search(card, q),
      hasBlob: data.stories.hasBlob,
      blob: (id: StoryId, hash: ObjectId): string | undefined => data.stories.blobs(id, [hash]).get(hash),
      /** One attachment off a turn's line, its words kept; none when the node has no such attachment. */
      removeAttachment: (id: StoryId, node: NodeId, hash: string) => {
        if (!exists(id)) throw new NoStory({ id })
        const { session, turn } = open(id)
        if (turn.busy) throw new Busy()
        const removed = session.stripAttachment(node, hash)
        return removed && { ok: true as const, ...removed }
      },
      export: exporter({ data, cards, rowsOf }),
    },
    /** What a client draws a card by (session.ts `cardView`, the meta at the top) under the player's rows and the story's
     *  persona, with no story the one the card is on (`personaFor`, answered as `persona`): the local row as it stands,
     *  the mounted packs by name, and the one merge. A client merges nothing. Throws on no card, on no story, and on a
     *  story of another card: the card asked for is the card answered, never the story's in its place. */
    view: (card: CardId, story?: StoryId): CardView => {
      const read = cards.view(story === undefined ? { cardId: card } : { storyId: story, cardId: card })
      if (!read.prepared) throw new Refused({ code: "no-card", message: `no card ${card}` })
      if (story !== undefined && !read.rows.story) throw new NoStory({ id: story })
      if (story !== undefined && read.rows.story?.card !== card)
        throw new InvalidRequest({ message: `story ${story} is not of card ${card}` })
      return cardViewOf(read.rows, read.prepared)
    },
    /** A story's card view (`GET /card`): the same, its card and rows read with the story in the one batch. */
    storyView: (story: StoryId): CardView => {
      const read = cards.view({ storyId: story })
      if (!read.rows.story) throw new NoStory({ id: story })
      if (!read.prepared) throw new Refused({ code: "no-card", message: `no card ${read.rows.story.card}` })
      return { ...cardViewOf(read.rows, read.prepared), revision: clocks.now(story) }
    },
    hats: conn.hats,
    packs: {
      transfer: (body: unknown) => transferPack(data, body),
      /** By name, the install's default marked. */
      list: (): (Layer & { default?: true })[] => data.packs.listMarked(),
      /** Written; `default` true marks it the install's default, false clears the mark when it is this one's, absent
       *  leaves the mark as it is. A pack's id may not be a rank's name: `from` says which row an item came from; nor
       *  `base` or `harness`, the ranks of libraries before (sqlite-overlay.ts). */
      put: (value: unknown, rev?: string): (Layer & { default?: true })[] => {
        const { default: mark, ...rest } = (value ?? {}) as { default?: unknown }
        const id = "id" in rest ? rest.id : undefined
        const existing = typeof id === "string" && !Schema.is(PackId)(id) && data.packs.get(id) !== undefined
        const r = readInput(existing ? decodeStoredLayer : decodeLayer, rest)
        if (["card", "local", "base", "harness"].includes(r.id))
          throw new InvalidRequest({ message: `${r.id}: a reserved id` })
        if (r.id.includes("/"))
          throw new InvalidRequest({ message: `${r.id}: a pack id has no / (it prefixes the pack's entry ids)` })
        return data.packs.putAndList(r, mark, rev)
      },
      /** A settings copy with its own checkpoint. */
      fork: (source: string, fallbackName?: string) =>
        data.packs.edit([source], true, ([old], nameFor) => {
          const name = old.name.trim() || fallbackName?.trim()
          if (!name) throw new InvalidRequest({ message: "a copy of an unnamed pack needs a name" })
          const copy = { ...old, id: PackId.make(crypto.randomUUID()), name: nameFor(name) }
          return { write: [copy], result: copy }
        }),
      del: data.packs.del,
      delAndList: data.packs.delAndList,
    },
    secrets: conn.secrets,
    providers: conn.providers,
    network: data.network,
    agents: { ...conn.roles, ...agentWrites(ports, conn.roles, outside.live) },
    setBudget: conn.setBudget,
    budget: conn.budget,
    decision: conn.decision,
    /** The model-name table in force (names.ts), cached per configVersion. */
    names: currentNames,
    /** The same, brought up to models.dev's first; throws when it cannot be read. */
    pullNames: () => pull(data),
    /** The install's cards (shelf.ts) and the card libraries it knows (depot.ts). */
    cards,
    depots: depots({ data, shelf: cards, fetch, local: localDepot }),
    /** One card by its own link: fetched once, through the same gate as a file, the link kept as its origin. A .zip
     *  link is the card with its files; a text link carries none, so a card naming local files is refused. */
    importLink: async (url: string, { replace = false } = {}) => {
      const at = url.trim()
      const bytes = await readHttpsBytes(at, { fetch, code: "link-unreadable", maxBytes: BUNDLE_UPLOAD_BYTES })
      return cards.installFrom(bytesSource(bytes, at), { via: "link", url: at }, { replace })
    },
    /** Read-only Stage 1 (`narrate`) Prompt Tree preview of a hat, card or story; no writes, no calls (library-preview.ts). */
    preview,
    personas: {
      list: data.personas.listMarked,
      put: data.personas.putAndList,
      del: data.personas.del,
      delAndList: data.personas.delAndList,
    },
    appearance: data.appearance,
    storage: storageLibrary({
      data,
      pinned: () => [...[...sessions.entries()].flatMap(([id, s]) => (s.turn.pinned ? [id] : [])), ...chats.pinned()],
      reopen: (id) => {
        sessions.delete(id)
        clocks.of(id).tick()
        chats.reopen(id)
      },
    }),
  }
}
export type Library = ReturnType<typeof library>
