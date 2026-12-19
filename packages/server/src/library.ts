// The library behind the wire: stories, personas, packs, cards, and turns over `data.ts`.
// Each request names its story (`x-tavern-story`); `session(id)` opens that story's session on first use from the
// cache and keeps it, so two clients on two stories never move each other. What every story shares is the install's:
// the player's rows and personas, and the connections (library-connections.ts: hats, providers, routing). The player's
// rows are read on every request (`rowsOf`), so a session holds none of them; deleting a pack takes it off every card
// it hung on. Every turn's stream passes through the `logbook` (logbook.ts), which only reads it: the story's store
// files the turn's calls with the nodes they belong to (sqlite-stories.ts `store`). A library given none has a silent
// one (nothing is printed before a host says it is up).
import { CardId, NodeId, PackId, PersonaId, type RunId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { turnNoteHashes } from "@effect-tavern/runtime/src/context-engine/notes.ts"
import { readInput } from "./request-input.ts"
import { diagnose, publicFailure } from "./failure.ts"
import { InvalidRequest, NoStory } from "./errors.ts"
import type { Fetch } from "@effect-tavern/provider/src/connection.ts"
import type { CompileOptions, Model } from "@effect-tavern/provider"
import { compileViewScripts } from "@effect-tavern/runtime/src/frontend/transpile.ts"
import { FREE_CHAT_ID, type CardRow, type CardView, type StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { author } from "./author.ts"
import { transferPack } from "./pack-transfer.ts"
import { hasCardPersona, personaLabel, type Card } from "@effect-tavern/runtime/src/card.ts"
import { decodeLayer, decodeStoredLayer, type Layer, type Local, type Rows } from "@effect-tavern/runtime/src/layer.ts"
import { LocalMetadataPayload, type StoryPatchPayload } from "@effect-tavern/runtime/src/api.ts"
import type { PreparedCard } from "@effect-tavern/runtime/src/assembly.ts"
import type { RunCodeModeEffect } from "@effect-tavern/runtime/src/sandbox/index.ts"
import type { PureInvoker } from "@effect-tavern/runtime/src/state-check.ts"
import type { WindowView } from "@effect-tavern/runtime/src/budget.ts"
import {
  cardView,
  makeSession,
  type Phase,
  type Routing,
  type Session,
  type Turn as Logged,
} from "@effect-tavern/runtime/src/session.ts"
import { Effect, Schema, Stream } from "effect"
import type { Code } from "./term/index.ts"
import type { Failure, RunStart, TimelineEvent } from "@effect-tavern/runtime/src/projection.ts"
import type { Data } from "./data.ts"
import type { StoryHead, ViewRows } from "./sqlite-view.ts"
import { leasedMediaCas, memoryMediaCas, type MediaCas } from "./media-cas.ts"
import { ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import { depots, type LocalDepotProvider } from "./depot.ts"
import { openLogbook, type Logbook } from "./logbook.ts"
import type { Exported } from "./export.ts"
import { names, pull } from "./names.ts"
import { readHttpsBytes } from "./remote.ts"
import { bytesSource } from "./read-source-https.ts"
import { BUNDLE_UPLOAD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { Refused, shelf } from "./shelf.ts"
import type { Activity } from "@effect-tavern/runtime/src/library.ts"
import { Busy, makeTurn, timelineChange, type Out, type Turn } from "@effect-tavern/runtime/src/story-turn.ts"
import { revisionClocks } from "./revisions.ts"
import { SESSIONS, sessionCache } from "./session-cache.ts"
import { connections } from "./library-connections.ts"
import { previewer } from "./library-preview.ts"
import { fetchedPicks, picks } from "./library-picks.ts"
import { checkpointsWire } from "./library-checkpoints.ts"

type StoryPatch = typeof StoryPatchPayload.Type
export type PublicError = Failure & { kind: "error"; code: Code; phase: Phase }
export type PublicEvent = TimelineEvent | PublicError | RunStart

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
}: {
  data: Data
  /** The pool of cards' bundle files (media-cas.ts): a directory for a server, the app's own, a test's memory. */
  media?: MediaCas
  /** Local directory card library backend (CLI/server hosts only; omitted in browser/WebView bundles). */
  localDepot?: LocalDepotProvider
  model?: (phase: Phase, onExchange?: CompileOptions["onExchange"]) => Model
  pinned?: boolean
  fetch?: Fetch
  logbook?: Logbook
  sessionCap?: number
  preparedBytes?: number
  preparePure?: (source: string) => PureInvoker
  runCodeModeEffect?: RunCodeModeEffect
}) => {
  const pureOpt = preparePure ? { preparePure } : undefined
  const pool = leasedMediaCas(media)
  // bytes go after the pointers: a write's GC hands what it released to the leased pool once committed
  data.media.onRelease((hashes) => void pool.deleteMany(hashes.map((h) => ObjectId.make(h))).catch(() => {}))
  const conn = connections({ data, env, pinned })
  const fetch = cardFetch ?? conn.network({})
  const liveCards = new Map<CardId, number>()
  const sessions = sessionCache<StoryId, { session: Session; turn: Turn; card: CardId }>({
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
  const { personaOf, rowsOf, resolveRows } = picks(data)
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
  /** What a client draws a card by (session.ts `cardView`, the meta at the top) under the player's rows and the story's
   *  persona, with no story the one the card is on (`personaFor`, answered as `persona`): the local row as it stands,
   *  the mounted packs by name, the one merge, and with a story the plan and the window at its head (`standing`). A
   *  client merges nothing. All of it from one view read (`r`). */
  /** A story's plan and window at its head (session.ts `standing`), its budget and narrate's hat off the view's rows. */
  const standing = (story: StoryHead, rows: Rows, r: ViewRows): Pick<CardView, "plan" | "window"> => {
    const providers = (id: string) => r.providers.find((p) => p.id === id)
    const routing = (r.routing as Routing | undefined) ?? {}
    const budget = (nonHistory: number) => conn.budgetIn(routing, providers, nonHistory)
    return session(story.id, story).standing(rows, story.policy ?? undefined, budget, conn.narrateHatIn(routing))
  }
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
      persona: c.hasPlayerCharacter === false || (on.yields && hasCardPersona(c)) ? null : (picked?.id ?? null),
      cardPersonaLabel: personaLabel(c.persona) || undefined,
      ...(r.story && standing(r.story, rows, r)),
      personaChoice: on.yields ? "follow" : on.id == null ? "none" : "picked",
      follows: hasCardPersona(c) || c.hasPlayerCharacter === false ? null : picks.defaultPersona(),
    }
  }
  const row = (id: StoryId) => data.stories.get(id)
  const exists = (id: StoryId) => row(id) !== undefined
  const clocks = revisionClocks()
  /** A story's session and its turn, opened on its first request on the story's card, the same ones after. */
  const open = (id: StoryId, pre?: StoryHead) => {
    const had = sessions.get(id)
    if (had) return had
    const r = pre ?? row(id)
    if (!r) throw new InvalidRequest({ message: `no story ${id}` })
    const cardId = cards.prepared(r.card).card.id
    const store = data.store<Logged>(id, logbook.traceLost)
    const session = makeSession({
      // the card as the shelf holds it now, and the player's rows as they stand: read on every request (runtime
      // session.ts `assemble`), so a workshop save or a pack toggle needs no new session
      card: () => cards.prepared(cardId),
      rows: () => {
        const picked = data.pickRows({ cardId, storyId: id })
        const p = fetchedPicks(picked)
        return rowsOf(cardId, personaOf(picked.story?.persona, picked.story?.yields, p.persona), picked.story?.pack, p)
      },
      model: conn.model,
      decision: conn.boundDecision,
      store,
      hat: conn.hat,
      narrateHat: conn.narrateHat,
      budget: conn.budget,
      evidence: data.evidence(id),
      storyPolicy: () => row(id)?.policy ?? undefined,
      revision: clocks.of(id),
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
      () => void conn.model("direct"),
    )
    const opened = { session, turn, card: cardId }
    liveCards.set(cardId, (liveCards.get(cardId) ?? 0) + 1)
    sessions.set(id, opened)
    return opened
  }
  const session = (id: StoryId, pre?: StoryHead): Session => open(id, pre).session
  const activity = (id: StoryId): Activity => sessions.peek(id)?.turn.activity ?? { busy: null }
  // Capture the session which produced the stream, even when its card is replaced before consumption.
  const events = (story: StoryId, s: Session, stream: Stream.Stream<Out>): Stream.Stream<PublicEvent> =>
    stream.pipe(
      Stream.filter((e) => e.kind !== "call" && e.kind !== "exchange"),
      Stream.map((e): PublicEvent => {
        if (e.kind === "error") {
          const failure = diagnose(e.cause)
          return {
            kind: "error",
            phase: e.phase,
            ...publicFailure(failure),
            code: failure.facts.code,
            ...(failure.facts.code === "internal" && { story, at: e.at }),
          }
        }
        if (e.kind !== "change") return e
        return { kind: "change", ...timelineChange(s, e) }
      }),
    )
  const eachTurn = (f: (t: Turn) => Effect.Effect<void>) =>
    Effect.suspend(() =>
      Effect.forEach([...sessions.values()], ({ turn }) => f(turn), { concurrency: "unbounded", discard: true }),
    )
  return {
    reportDefect: logbook.defect,
    capabilityModels: conn.capabilityModels,
    /** The code sandbox card code runs in (QuickJS, with its limits), when the host has one. */
    sandbox: preparePure && runCodeModeEffect ? { preparePure, runCodeMode: runCodeModeEffect } : undefined,
    /** The model a stage runs on, as every session reads it on its next request. */
    model: conn.model,
    defaultModel: conn.defaultModel,
    author: author(() => conn.model("author"), pureOpt),
    checkpoints: checkpointsWire({ data, cards, checkedHat: conn.checkedHat }),
    session,
    abort: () => {
      for (const { turn } of sessions.values()) turn.abort()
    },
    close: eachTurn((t) => t.close),
    drain: eachTurn((t) => t.drain),
    /** A story's turn in flight (runtime story-turn.ts), beside its session. */
    turn: (id: StoryId): Turn => open(id).turn,
    /** One command through the story's door (runtime story-turn.ts `start`), decoded there once. */
    submit: (id: StoryId, action: unknown) => {
      const { session, turn } = open(id)
      return events(id, session, readInput(turn.start, action, "Invalid turn action"))
    },
    attach: (id: StoryId) => {
      const { session, turn } = open(id)
      const at = turn.attach()
      return at && { ...at, events: events(id, session, at.events) }
    },
    stop: (id: StoryId, runId?: RunId) => open(id).turn.stop(runId),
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
      pack: (card: CardId, pack?: PackId | null, reuseStory?: StoryId) =>
        data.locals.edit(card, { pack }, ["pack"], reuseStory),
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
      useCardPack: (id: StoryId) => {
        if (sessions.peek(id)?.turn.busy) throw new Busy()
        if (!data.stories.useCardPack(id))
          throw new Refused({
            code: "cannot-reuse-story",
            message: "the card can only reuse an empty story",
            status: 409,
          })
      },
      /** One story's own metadata (`PATCH /stories/:id`): title (blank clears to null), star, persona (null: none;
       *  `follow`: card/default), pack, the stage policy (whole; null clears; closing dream ends one in flight) and the
       *  window ceiling (null: the install's). Checked whole, written in one batch, returning the row off its head. */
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
      create: (card: CardId): StoryId => {
        if (card === FREE_CHAT_ID && !cards.has(card)) cards.ensureFreeChat()
        return data.stories.new(card)
      },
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
      /** One story whole for export.ts: its row, the card it is of (and its theaters, to name the 小剧场), and its log
       *  tree; none when there is no story. A card gone from the shelf exports the prose alone. */
      export: (id: StoryId): Exported | undefined => {
        const story = data.stories.list(undefined, id)[0]
        if (!story) return undefined
        const found = data.cards.row(story.card)
        const snapshot = data.store<Logged>(id).read()!
        return {
          card: found ?? { id: story.card, title: story.card },
          story,
          snapshot,
          notes: data.evidence(id).readNoteBodies(snapshot.nodes.flatMap(turnNoteHashes)),
          theaters: found
            ? cardView(cards.prepared(story.card), rowsOf(story.card, undefined, story.pack)).layer.theaters
            : [],
        }
      },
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
      put: (value: unknown): (Layer & { default?: true })[] => {
        const { default: mark, ...rest } = (value ?? {}) as { default?: unknown }
        const id = "id" in rest ? rest.id : undefined
        const existing = typeof id === "string" && !Schema.is(PackId)(id) && data.packs.get(id) !== undefined
        const r = readInput(existing ? decodeStoredLayer : decodeLayer, rest)
        if (["card", "local", "base", "harness"].includes(r.id))
          throw new InvalidRequest({ message: `${r.id}: a reserved id` })
        if (r.id.includes("/"))
          throw new InvalidRequest({ message: `${r.id}: a pack id has no / (it prefixes the pack's entry ids)` })
        return data.packs.putAndList(r, mark)
      },
      /** A settings copy with its own checkpoint. */
      fork: (source: string, fallbackName?: string) =>
        data.packs.edit([source], true, ([old], nameFor) => {
          const name = old.name.trim() || fallbackName?.trim()
          if (!name) throw new InvalidRequest({ message: "a copy of an unnamed pack needs a name" })
          const copy = {
            ...old,
            id: PackId.make(crypto.randomUUID()),
            name: nameFor(name),
          }
          return { write: [copy], result: copy }
        }),
      del: data.packs.del,
      delAndList: data.packs.delAndList,
    },
    secrets: conn.secrets,
    providers: conn.providers,
    network: data.network,
    routing: conn.routing,
    /** The install's recent transcript budget as resolved, nothing beside the history counted; a story's rides its view
     *  (`CardView.window`), over what its next request carries. */
    budget: (): WindowView => ({ budget: conn.budget() }),
    decision: conn.decision,
    /** The model-name table in force (names.ts). */
    names: () => names(data),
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
    /** Read-only Stage 1 (`narrate`) Prompt Tree preview of one facet (hat, card or story), with zero DB writes or LLM
     *  calls (library-preview.ts). */
    preview: previewer({ cards, conn, env, pureOpt, resolveRows, row, session }),
    personas: {
      list: data.personas.listMarked,
      put: data.personas.putAndList,
      del: data.personas.del,
      delAndList: data.personas.delAndList,
    },
    themes: { list: data.themes.listMarked, put: data.themes.putAndList, delAndList: data.themes.delAndList },
  }
}
export type Library = ReturnType<typeof library>
