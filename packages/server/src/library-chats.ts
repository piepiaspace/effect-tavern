// The free chats behind the wire (#352): a holder per conversation beside the stories' (library.ts), each its session
// (runtime chat-session.ts) over its SQLite rows (sqlite-chats.ts) under its run gate (run-gate.ts): one run at a time,
// late attach with the snapshot and the open questions, a stop or an answer naming its run. What a chat runs on is the
// install's: the pair it names or the routing's main model, its hat when it names one, the catalog with the host's ports,
// models, sandbox and an audit into the logbook, and the incident grant the host bound it to, read from its row.
// A chat is opened by its first line in one step: the session runs over a store with no row yet, and its first write (the
// first node, pending) creates the row with it, so a run refused before it writes (no model, a protocol conflict) or
// stopped before it leaves nothing, and a `created` frame names the conversation the moment it exists. A `requestId`
// makes a retried open (a dropped connection) the same one: it attaches to that run, never a second conversation.
// Every write is one batch: one crossing of the app's /__db bridge.
// A chat with no title is given one once a run of it lands (library-chat-titles.ts).
import {
  applyChatSettingsPatch,
  chatTurnBlobHashes,
  storedChatSettings,
  type ChatIncidentGrant,
  type ChatInput,
  type ChatSettings,
  type ChatTurn,
} from "@effect-tavern/runtime/src/chat.ts"
import {
  ChatOpen,
  runs,
  type ChatAnswer,
  type ChatFrame,
  type ChatStopped,
} from "@effect-tavern/runtime/src/chat-protocol.ts"
import { makeChatSession, type ChatEvent, type ChatSession } from "@effect-tavern/runtime/src/chat-session.ts"
import type { ChatStore } from "@effect-tavern/runtime/src/chat-store.ts"
import type { ChatCatalog } from "@effect-tavern/runtime/src/chat-tools.ts"
import type { ChatPatchPayload, ChatPatched, ChatView } from "@effect-tavern/runtime/src/api-chats.ts"
import { AuditRef } from "@effect-tavern/runtime/src/catalog/authorize.ts"
import type { ChangeSink } from "@effect-tavern/runtime/src/catalog/execute.ts"
import type { RouteFacts } from "@effect-tavern/runtime/src/catalog/evidence.ts"
import { freezeIncident } from "@effect-tavern/runtime/src/catalog/incident.ts"
import type { AnyOp, OpPorts } from "@effect-tavern/runtime/src/catalog/op.ts"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import { CodeSandbox, ModelRouter } from "@effect-tavern/runtime/src/capabilities/env.ts"
import { routeModels } from "@effect-tavern/runtime/src/capabilities/router.ts"
import { NodeId, type ObjectId, type RunId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { ChatRow, Hit, StoredChat } from "@effect-tavern/runtime/src/library.ts"
import type { Log } from "@effect-tavern/runtime/src/log.ts"
import { attachmentHashes } from "@effect-tavern/runtime/src/prompt-input.ts"
import { checkRevision, revisionClock, type RevisionClock } from "@effect-tavern/runtime/src/revision.ts"
import { Busy, makeRunGate, RunOver } from "@effect-tavern/runtime/src/run-gate.ts"
import type { ChatCall, FiledCall } from "@effect-tavern/runtime/src/session.ts"
import { stageHat } from "@effect-tavern/runtime/src/stage-route.ts"
import { Context, Effect, Schema, Stream } from "effect"
import type { Data } from "./data.ts"
import { NoChat, NoStory } from "./errors.ts"
import { chatBackup, chatMarkdown, type ExportedChat } from "./export-chat.ts"
import { chatTitles, type Titling } from "./library-chat-titles.ts"
import type { connections } from "./library-connections.ts"
import type { Logbook } from "./logbook.ts"
import { readInput } from "./request-input.ts"
import { SESSIONS, sessionCache } from "./session-cache.ts"

/** How long a `requestId` names the open it began, once that open's run is over. */
const OPEN_REMEMBERED_MS = 10 * 60_000
/** Start with evidence and the manual. A repair may be proposed immediately, then applied with approval. */
const INCIDENT_SETTINGS: ChatSettings = { mode: "agent" }

const decodeOpen = Schema.decodeUnknownSync(ChatOpen)
/** A frame of the host's beside the session's events: the conversation exists now. */
type Created = Extract<ChatFrame, { kind: "created" }>
type HostEvent = ChatEvent | Created

const notFound = (id: StoryId) => new NoChat({ message: `no chat ${id}` })
const untraced = (node: NodeId) => new NoChat({ message: `node ${node}: no failed call is traced` })

export const chatLibrary = ({
  data,
  conn,
  externalMcp,
  ports,
  sandbox,
  logbook,
  changes,
  capacity = SESSIONS,
  ops = catalog,
}: {
  data: Data
  externalMcp: import("./external-mcp.ts").ExternalMcpRegistry
  conn: ReturnType<typeof connections>
  ports: OpPorts
  sandbox?: CodeSandbox["Service"] | undefined
  logbook: Logbook
  changes: ChangeSink
  capacity?: number
  /** The operations its tools are drawn from: the catalog's. */
  ops?: readonly AnyOp[] | undefined
}) => {
  // what a chat's calls name upstream: stable while this library is open, new on the next open (library.ts `epoch`)
  const epoch = crypto.randomUUID()
  const clocks = new Map<StoryId, RevisionClock>()
  const tick = epoch.slice(0, 8)
  const clockOf = (id: StoryId) => {
    let c = clocks.get(id)
    if (!c) clocks.set(id, (c = revisionClock(tick)))
    return c
  }

  interface Holder {
    /** None until the open's first write creates the row. */
    id: StoryId | undefined
    /** Last known stored row metadata, updated on create/open/patch/sync so stream completion avoids extra DB reads. */
    meta: StoredChat | undefined
    /** The turn and phase when a title was last asked for by itself. */
    titledAt?: Titling["titledAt"]
    readonly session: ChatSession
    readonly gate: ReturnType<typeof gateOf>
  }
  const held = sessionCache<StoryId, Holder>({
    capacity,
    pinned: (h) => h.gate.pinned,
    dropped: (h) => h.gate.abort(),
  })
  /** The opens a `requestId` began, with when each was last seen running. */
  const opening = new Map<string, { holder: Holder; seen: number }>()

  const catalogOf = (chat: () => StoryId | undefined): ChatCatalog => {
    let services = Context.make(ModelRouter, routeModels(conn.capabilityModels())).pipe(
      Context.add(AuditRef, {
        record: (entry) =>
          Effect.sync(() => {
            const id = chat()
            if (id !== undefined) logbook.audit(id, entry)
          }),
      }),
    )
    if (sandbox) services = Context.add(services, CodeSandbox, sandbox)
    // A chat opened by its first line acquires its id when the pending node lands, before its tools are bound.
    return {
      ops,
      external: externalMcp.forStory(chat),
      ports,
      services: services as Context.Context<unknown>,
      get conversation() {
        return chat()
      },
    }
  }

  const applyCommitted = (
    h: { meta: StoredChat | undefined },
    summary: { readonly updated: number; readonly turns: number; readonly last: unknown; readonly first: unknown },
  ): void => {
    if (!h.meta) return
    h.meta = {
      ...h.meta,
      updated: summary.updated,
      turns: summary.turns,
      last: (summary.last ?? null) as ChatInput | null,
      first: (summary.first ?? null) as ChatInput | null,
    }
  }

  /** A store for a chat with no row yet: its settings in memory until its first write, the first node, creates the row
   *  with that node in one batch (and the blobs it names); from then on the row's own store. */
  const unwritten = (
    h: { meta: StoredChat | undefined },
    settings: ChatSettings,
    created: (chat: StoredChat, log: Log<ChatTurn>) => void,
  ): ChatStore => {
    let real: ChatStore | undefined
    let own = storedChatSettings(settings)
    return {
      read: () => undefined,
      write: (change, log, filed) => {
        if (real) return real.write(change, log, filed)
        const node = change.node
        if (!node || node.id !== 0 || node.parent !== null) throw new Error("a chat's first write is its first node")
        const { id: _id, parent: _parent, ...first } = node
        const { chat } = data.chats.create(own, first, filed?.bodies)
        real = data.chatStore(chat.id, logbook.traceLost, (summary) => applyCommitted(h, summary))
        created(chat, log)
        if (filed?.calls.length) real.write(change, log, filed)
      },
      readBlobs: (hashes) => real?.readBlobs(hashes) ?? new Map(),
      settings: {
        read: () => real?.settings.read() ?? own,
        patch: (patch) => (real ? real.settings.patch(patch) : (own = applyChatSettingsPatch(own, patch))),
      },
      grant: () => real?.grant(),
    }
  }

  const titles = chatTitles({ data, conn, epoch, opened: held.peek })
  const gateOf = (h: Holder, session: ChatSession, announced: () => StoryId | undefined) =>
    makeRunGate(
      {
        ...session.adapter,
        ended: (_command, end) => {
          if (end !== "aborted") titles.auto(h)
        },
        run: (command, signal) =>
          logbook
            .chat(() => h.id, session.adapter.run(command, signal))
            .pipe(
              Stream.tap((e) => (e.kind === "changed" ? changes.announce(e.changes) : Effect.void)),
              Stream.map((e): HostEvent[] => {
                const id = announced()
                return id === undefined ? [e] : [{ kind: "created", conversation: id }, e]
              }),
              Stream.flattenIterable,
            ),
        reduce: (view, e) => (e.kind === "created" ? view : session.adapter.reduce(view, e)),
      },
      () => {
        if (h.id !== undefined) held.evict()
      },
    )

  /** A holder over `store`: the session on the install's models, hats and catalog, under its gate. */
  const holder = (
    id: StoryId | undefined,
    meta: StoredChat | undefined,
    store: (h: Holder, announce: (chat: StoredChat, log: Log<ChatTurn>) => void) => ChatStore,
  ): Holder => {
    let fresh: StoryId | undefined
    const h = { id, meta } as { -readonly [K in keyof Holder]: Holder[K] }
    const clock = id === undefined ? revisionClock(tick) : clockOf(id)
    h.session = makeChatSession({
      store: store(h, (chat, log) => {
        h.id = fresh = chat.id
        h.meta = chat
        clocks.set(chat.id, clock)
        held.set(chat.id, h)
        titles.auto(h, log)
      }),
      models: { resolve: (pair, onExchange) => conn.chatModel(pair, onExchange, `${epoch}-${h.id ?? "new"}`) },
      hat: conn.hat,
      pack: data.packs.get,
      catalog: catalogOf(() => h.id),
      revision: clock,
    })
    h.gate = gateOf(h, h.session, () => {
      const id = fresh
      fresh = undefined
      return id
    })
    return h
  }

  /** A chat's holder, opened on its first request and kept after; a chat that is not here is a 404. Returns the
   *  freshly read row on cold open so `chats.get` avoids a duplicate SQL query. */
  const openWithRow = (id: StoryId): { holder: Holder; row?: StoredChat } => {
    const had = held.get(id)
    if (had) return { holder: had }
    const found = data.chats.get(id)
    if (!found) throw notFound(id)
    const h = holder(id, found, (target) =>
      data.chatStore(id, logbook.traceLost, (summary) => applyCommitted(target, summary)),
    )
    held.set(id, h)
    return { holder: h, row: found }
  }
  const open = (id: StoryId): Holder => openWithRow(id).holder

  /** What a reader decodes: the gate's and the session's frames, the logbook's events (each exchange, each call) left
   *  out. */
  const frames = (events: Stream.Stream<unknown>): Stream.Stream<ChatFrame> =>
    Stream.filter(
      events as Stream.Stream<ChatFrame | { kind: "exchange" | "call" }>,
      (e): e is ChatFrame => e.kind !== "exchange" && e.kind !== "call",
    )
  /** Returns the exact SQLite-committed `ChatRow` (updated by `create`, `patch`, and `logStore` `RETURNING updated`)
   *  so every subscriber shares the exact committed timestamp with 0 extra DB reads. */
  const syncRow = (h: Holder): ChatRow | undefined => {
    if (h.id === undefined || !h.meta) return undefined
    h.meta = { ...h.meta, settings: h.session.settings }
    return row(h.meta)
  }
  /** Emitted after a chat stream ends cleanly (without an error) so clients patch row and revision without refetches. */
  const withSync = (h: Holder, stream: Stream.Stream<ChatFrame>): Stream.Stream<ChatFrame> => {
    let errored = false
    return Stream.concat(
      stream.pipe(
        Stream.tap((e) =>
          Effect.sync(() => {
            if (e.kind === "error") errored = true
          }),
        ),
      ),
      Stream.suspend(() => {
        if (errored) return Stream.empty
        const chat = syncRow(h)
        if (!chat) return Stream.empty
        let inherited: ReturnType<ChatSession["inherited"]> | undefined
        try {
          inherited = h.session.inherited()
        } catch {
          // Database may already be closed during teardown.
        }
        return Stream.succeed<ChatFrame>({
          kind: "synced",
          chat,
          revision: h.session.revision(),
          ...(inherited !== undefined && { inherited }),
        })
      }),
    )
  }
  /** A late reader's frames: the run's snapshot and open questions, then its live events; none when nothing runs. */
  const attachTo = (h: Holder, answers: boolean, prefix?: Created): Stream.Stream<ChatFrame> | undefined => {
    const at = h.gate.attach({ answers })
    if (!at) return prefix && Stream.succeed(prefix)
    const { events, snapshot, detach, ...rest } = at
    const attached: ChatFrame = { kind: "attach", ...rest, ...snapshot }
    return withSync(
      h,
      Stream.concat(Stream.fromIterable<ChatFrame>(prefix ? [prefix, attached] : [attached]), frames(events)),
    ).pipe(Stream.ensuring(Effect.sync(detach)))
  }
  const row = (r: StoredChat): ChatRow => ({ ...r, busy: held.peek(r.id)?.gate.current !== undefined })
  /** A node's last failed call frozen (its request's shape, the upstream's error masked, the route and hat it ran under;
   *  no prose, no key) into a grant only the host writes, and a chat opened on it with the diagnostics and the manual
   *  enabled; the chat already bound to that call when one is. */
  const bound = (
    about: Pick<ChatIncidentGrant, "source" | "conversationId" | "nodeId">,
    { seq, call }: { readonly seq: number; readonly call: FiledCall },
    route: RouteFacts | undefined,
    hatId: string | undefined,
  ): { chat: ChatRow } => {
    const hat = hatId === undefined ? undefined : conn.hat(hatId)
    const frozenEvidence = freezeIncident({ call, ...(route && { route }), ...(hat && { hat }) })
    const grant = { ...about, callSeq: seq, phase: call.phase, boundAt: Date.now(), frozenEvidence }
    return { chat: row(data.chats.bound(INCIDENT_SETTINGS, grant)) }
  }
  const forget = () => {
    const now = Date.now()
    for (const [key, o] of opening) {
      if (o.holder.gate.current) o.seen = now
      else if (now - o.seen > OPEN_REMEMBERED_MS) opening.delete(key)
    }
  }
  /** Every holder with a run, the opens not yet written among them. */
  const holders = () => [
    ...held.values(),
    ...[...opening.values()].map((o) => o.holder).filter((h) => h.id === undefined),
  ]

  return {
    list: (): ChatRow[] => data.chats.list().map(row),
    search: (q: string): Hit[] => data.chats.search(q),
    /** `POST /chats`: a conversation opened by its first line, its frames from the run's id on; refused (thrown)
     *  before anything is written when its run could not go. A `requestId` seen before answers that open: its
     *  conversation once it exists, and its run while it goes. */
    open: (raw: unknown, answers = false): Stream.Stream<ChatFrame> => {
      const o = readInput(decodeOpen, raw)
      forget()
      const again = o.requestId === undefined ? undefined : opening.get(o.requestId)
      if (again) {
        const h = again.holder
        return (
          attachTo(h, answers, h.id === undefined ? undefined : { kind: "created", conversation: h.id }) ?? Stream.empty
        )
      }
      const h = holder(undefined, undefined, (target, announce) => unwritten(target, o.settings ?? {}, announce))
      const events = h.gate.begin(h.session.command({ kind: "send", input: o.input }), { answers })
      if (o.requestId !== undefined) opening.set(o.requestId, { holder: h, seen: Date.now() })
      return withSync(h, frames(events))
    },
    /** `GET /chats/:id`: the conversation read whole, with its row. */
    get: (id: StoryId): ChatView => {
      const { holder: h, row: pre } = openWithRow(id)
      const r = pre ?? data.chats.get(id)
      if (!r) throw notFound(id)
      return { ...h.session.timeline(), chat: row(r) }
    },
    /** `POST /chats/:id/commands`: a run's frames, or the one change a write that asks no model makes. `Busy` while a
     *  run holds the conversation; refused before anything when the command or its run could not go. */
    command: (id: StoryId, raw: unknown, answers = false): Stream.Stream<ChatFrame> => {
      const h = open(id)
      if (h.gate.current) throw new Busy()
      const c = h.session.command(raw)
      if (runs(c)) return withSync(h, frames(h.gate.begin(c, { answers })))
      return withSync(h, Stream.succeed<ChatFrame>(h.session.write(c as Parameters<ChatSession["write"]>[0])))
    },
    attach: (id: StoryId, answers = false) => attachTo(open(id), answers),
    /** The run named (unnamed: whatever runs now) stopped; its first node is written in the step that began it, so a
     *  stop finds it written and halts it ("halted"), or finds the run over (null). */
    stop: (id: StoryId, runId?: RunId): ChatStopped => ({ stopped: open(id).gate.stop(runId) }),
    answer: (id: StoryId, runId: RunId, ask: string, answer: ChatAnswer): { answered: boolean } => {
      try {
        return { answered: open(id).gate.answer(ask, answer, runId) }
      } catch (e) {
        if (e instanceof RunOver) return { answered: false }
        throw e
      }
    },
    /** `PATCH /chats/:id`: its Run settings through its session (decided on `expectedRevision`, refused stale
     *  before anything is written), then its title and star; the row as it stands and the revision. */
    patch: (id: StoryId, p: ChatPatchPayload): ChatPatched => {
      const h = open(id)
      let revision = h.session.revision()
      if (p.settings) revision = h.session.patchSettings(p.settings, p.expectedRevision).revision
      else checkRevision(revision, p.expectedRevision)
      const meta = {
        ...(p.title !== undefined && { title: p.title?.trim() || null }),
        ...(p.starred !== undefined && { starred: p.starred }),
      }
      const r = Object.keys(meta).length ? data.chats.patch(id, meta) : data.chats.get(id)
      if (!r) throw notFound(id)
      h.meta = r
      return { chat: row(r), revision }
    },
    /** `POST /chats/:id/title`: `auto`, the title it has, else the one being asked for or a first one asked now; else
     *  one made again, over the title it has as it is asked (a name given after that stands). */
    title: async (id: StoryId, auto = false) => titles.title(id, open(id), auto),
    /** Gone with its nodes, its calls and every blob no other edge keeps; `Busy` while a run holds it. */
    del: (id: StoryId): ChatRow[] => {
      if (held.peek(id)?.gate.current) throw new Busy()
      if (!data.chats.del(id)) throw notFound(id)
      Effect.runFork(titles.drop([id]))
      held.delete(id)
      clocks.delete(id)
      return data.chats.list().map(row)
    },
    /** The idle chats among `ids` gone in one transaction; a busy one, a story's id or a stranger's left alone. */
    delMany: (ids: readonly StoryId[]): ChatRow[] => {
      const gone = data.chats.delMany(ids.filter((id) => !held.peek(id)?.gate.current))
      Effect.runFork(titles.drop(gone))
      for (const id of gone) {
        held.delete(id)
        clocks.delete(id)
      }
      return data.chats.list().map(row)
    },
    /** A node's model requests, one a step, each as it was sent (the Inspector). */
    calls: (id: StoryId, node: NodeId): ChatCall[] => {
      if (!open(id).session.log.nodes.has(node)) throw new NoChat({ message: `no node ${node}` })
      return data.chatCalls(id).get(node)
    },
    /** Whether this chat's nodes name `hash` (without reading the blob body). */
    hasBlob: (id: StoryId, hash: ObjectId): boolean => data.chats.hasBlob(id, hash),
    /** A blob this chat's nodes name, whole; none for a hash it does not name. */
    blob: (id: StoryId, hash: ObjectId): string | undefined => data.chats.blobs(id, [hash]).get(hash),
    /** One attachment off a turn's line, its words kept; `Busy` while a run holds the chat. */
    removeAttachment: (id: StoryId, node: NodeId, hash: string) => {
      const h = open(id)
      if (h.gate.current) throw new Busy()
      const removed = h.session.stripAttachment(node, hash)
      if (!removed) throw new NoChat({ message: `node ${node} has no attachment ${hash}` })
      return { ok: true as const, ...removed }
    },
    /** The chats held through a write under their sessions (library.ts `storage`), and the rest opened again from it. */
    pinned: (): StoryId[] => holders().flatMap((h) => (h.id !== undefined && h.gate.pinned ? [h.id] : [])),
    reopen: (id: StoryId) => {
      held.delete(id)
      clocks.get(id)?.tick()
    },
    /** One chat whole for export-chat.ts: its row, its log tree, the blobs its nodes name; none when it is no chat. */
    exported: (id: StoryId): ExportedChat | undefined => {
      const chat = data.chats.get(id)
      if (!chat) return undefined
      const store = data.chatStore(id)
      const snapshot = store.read() ?? { nodes: [], head: null, next: NodeId.make(0) }
      const grant = data.chats.grant(id) ?? undefined
      return {
        chat,
        snapshot,
        blobs: store.readBlobs(snapshot.nodes.flatMap((t) => [...chatTurnBlobHashes(t), ...attachmentHashes(t.input)])),
        ...(grant && { grant }),
      }
    },
    /** `POST /stories/:id/nodes/:node/incident`: a story's failed node, on the route and hat its stage goes out with. */
    incident: (story: StoryId, node: NodeId): { chat: ChatRow } => {
      if (!data.stories.get(story)) throw new NoStory({ id: story })
      const failed = data.calls(story).failed(node)
      if (!failed) throw untraced(node)
      const { phase, execution, via } = failed.call
      // a hat goes out on a direct call alone: an agent's loop and a decision pass wear none
      const hat = execution === "agent" || via === "decision" ? undefined : stageHat(conn.activeRouting(), phase)
      return bound({ source: "story", conversationId: story, nodeId: node }, failed, conn.routeFacts(phase), hat)
    },
    /** `POST /chats/:id/nodes/:node/incident`: a chat's own failed turn, on what its run recorded whatever the settings
     *  say since; a turn with no run on it goes by the settings, else the main model. */
    chatIncident: (id: StoryId, node: NodeId): { chat: ChatRow } => {
      const { session } = open(id)
      const failed = data.chatCalls(id).failed(node)
      if (!failed) throw untraced(node)
      const run = session.log.nodes.get(node)?.run
      const pair = run ?? session.settings.model ?? conn.activeRouting().default
      const route = conn.pairFacts(pair, run?.effort)
      return bound({ source: "chat", conversationId: id, nodeId: node }, failed, route, run?.hat)
    },
    markdown: chatMarkdown,
    backup: chatBackup,
    abort: () => {
      for (const h of holders()) h.gate.abort()
      Effect.runFork(titles.drop())
    },
    close: Effect.suspend(() =>
      Effect.forEach(holders(), (h) => h.gate.close, { concurrency: "unbounded", discard: true }),
    ).pipe(Effect.andThen(titles.drop())),
  }
}
export type ChatLibrary = ReturnType<typeof chatLibrary>
