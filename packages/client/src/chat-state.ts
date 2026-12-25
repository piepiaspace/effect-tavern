// The conversation on the stage (#352): one at a time, as a story's Reading is (reading.ts): the active tab's free chat
// as last read (its log of ChatTurns, revision, Run settings and what they inherit, the incident grant), the run in
// flight on it as this reader follows it (the turn folded from its frames by the runtime's own fold, chat-fold.ts, and
// the questions it has open), a failure it ended in, and a stream lost on the way. Every stream of the conversation
// (an open by its first line, a command, an attach) is read here through one sink, so a reload, a late attach and a
// live run draw the same turn. The listing (chat-rows.ts) shows a run on the open one as busy at once. A draft keeps
// its line and Run settings per tab until the first line opens the conversation; nothing is written before then.
import { type ChatInput, type ChatSettings, storedChatSettings } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { chatRunStart, foldChatRun } from "@effect-tavern/runtime/src/chat-fold.ts"
import type {
  ChatFailure,
  ChatFrame,
  ChatLiveTurn,
  ChatQuestion,
  ChatAnswer,
  ChatRunView,
  ChatWireCommand,
} from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { NodeId, RunId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import * as Atom from "./atom.ts"
import { registry, sameItems } from "./atom.ts"
import { cancelReviseLine, landLine, parkNext, refuseLine, revisions, takeNext, takeOffLine } from "./chat-lines.ts"
import { type ChatDraft, draftOf, inputOf } from "./prompt-draft.ts"
import type { Sent } from "./revision.ts"
import { createDeltaQueue, type DeltaQueue } from "./chat-delta.ts"
import { sameCompletedTools } from "./chat-index.ts"
import {
  createChatSyncTracker,
  failureOf,
  fromTimeline,
  upsertChatRowIn,
  type ChatSyncTracker,
  type Held,
} from "./chat-sync.ts"
import { refreshChange } from "./wire.ts"
import { notify } from "./toast.ts"
import { t } from "./i18n.ts"
import * as wire from "./chat-wire.ts"
import { busy, chatRows, fetchChats, firstTitle, rowWith } from "./chat-rows.ts"
import { newId } from "./id.ts"
import { activeOf, clearHomeDraft, draftKeyOf, returnDraft, tabs } from "./tab-state.ts"
import { flushDesk } from "./workshop-desk.ts"

export interface Ask {
  readonly ask: string
  readonly runId: RunId
  readonly question: ChatQuestion
}
/** The run in flight as followed here: its id once named, its turn so far, its open questions. */
export interface Live {
  readonly runId: RunId | null
  readonly view: ChatRunView
  readonly asks: readonly Ask[]
}

export const held = Atom.make<Held | null>(null).pipe(Atom.keepAlive)
const liveRaw = Atom.make<Live | null>(null).pipe(Atom.keepAlive)
/** The live turn's snapshot for conversation indexing: updates only when completed tool-call facts change, never on text/reasoning deltas. */
export const liveIndexTurn = Atom.make<ChatLiveTurn | null>(null).pipe(Atom.keepAlive)
let latestIndexedTurn: ChatLiveTurn | null = null
const syncLiveIndex = (turn: ChatLiveTurn | null, viaRegistry: boolean): void => {
  if (sameCompletedTools(latestIndexedTurn, turn)) return
  latestIndexedTurn = turn
  if (viaRegistry) registry.set(liveIndexTurn, turn)
  else liveIndexTurn.set(() => turn)
}
const setLiveStructural = (next: Live | null): void => {
  registry.set(liveRaw, next)
  syncLiveIndex(next?.view.turn ?? null, true)
}
const updateLiveStructural = (f: (l: Live | null) => Live | null): void => {
  let nextTurn: ChatLiveTurn | null = null
  registry.update(liveRaw, (prev) => {
    const next = f(prev)
    nextTurn = next?.view.turn ?? null
    return next
  })
  syncLiveIndex(nextTurn, true)
}

export const live: Atom.Writable<Live | null> = Object.assign(() => liveRaw(), {
  pipe<B>(this: Atom.Writable<Live | null>, f: (self: Atom.Writable<Live | null>) => B): B {
    return f(this)
  },
  set: (f: (a: Live | null) => Live | null) => {
    activeDeltas?.cancel()
    activeDeltas = null
    let nextTurn: ChatLiveTurn | null = null
    liveRaw.set((prev) => {
      const next = f(prev)
      nextTurn = next?.view.turn ?? null
      return next
    })
    syncLiveIndex(nextTurn, false)
  },
})
export const failure = Atom.make<ChatFailure | null>(null).pipe(Atom.keepAlive)
/** The stream of a run dropped before its end: the run may go on; an attach picks it up again. */
export const lost = Atom.make(false).pipe(Atom.keepAlive)
/** Until the pending node arrives, the sent line and the revision it was sent as belong to the outgoing bubble. */
export const outgoing = Atom.make<Sent<ChatDraft> | null>(null).pipe(Atom.keepAlive)
/** A run is going on the open conversation, as far as this reader knows. */
export const running = Atom.make((get) => get(live) !== null || get(outgoing) !== null)

const emptyChatTurns: readonly ChatTurn[] = []

/** The tree as the reader draws it: root to head. */
const activeLog = Atom.make((get) => get(held)?.log)
export const line = Atom.make(
  (get) => {
    const log = get(activeLog)
    return log ? L.path(log) : emptyChatTurns
  },
  { equals: sameItems },
)

/** What the reader draws: the line, cut above a revised turn while its new line is on the way (reading-line.ts `drawn`). */
export const drawnLine = Atom.make(
  (get) => {
    const turns = get(line)
    const r = get(outgoing)?.revising
    const at = r ? turns.findIndex((n) => n.id === r.node) : -1
    return at < 0 ? turns : turns.slice(0, at)
  },
  { equals: sameItems },
)

/** Per-parent sibling lookup backed by a keyed projection so adding a turn under parent P wakes only turns under P. */
export const siblingsOf = Atom.parentIndex<ChatTurn>(() => activeLog())

// ───────── The revised line ─────────

/** The open conversation's revision. */
export const revision = Atom.make((get) => {
  const id = get(held)?.id
  return id === undefined ? undefined : get(revisions)[id]
})
export const isRevisingLine = Atom.selector<NodeId>(() => revision()?.node ?? null)
/** The line on its way has its node. */
const landed = (): void => {
  const sent = registry.get(outgoing)
  if (sent === null) return
  registry.set(outgoing, null)
  const h = registry.get(held)
  if (h) landLine(h.id, sent)
}
/** A revised turn no longer in the conversation ends its revision. */
const checkRevision = (): void => {
  const h = registry.get(held)
  const r = registry.get(revision)
  if (h && r && !h.log.nodes.has(r.node)) cancelReviseLine(h.id)
}

// ───────── The stream sink ─────────

let reading: AbortController | null = null
let generation = 0
/** Before creation the request belongs to its draft (tab-state.ts `draftKeyOf`). Switching readers must not cancel it. */
type Opening = {
  from: number
  line: ChatDraft
  settings: ChatSettings
  opened: (id: StoryId) => boolean
}
const opening = new Map<number, Opening>()
/** Who the next frames are for: the conversation on the stage, unless the stage moved on meanwhile. */
const mine = (gen: number) => gen === generation
let activeDeltas: DeltaQueue | null = null
const applyDeltaBatch = (batch: readonly Extract<ChatFrame, { kind: "text" | "reasoning" }>[]) => {
  registry.update(liveRaw, (l) => {
    if (!l) return l
    let view = l.view
    for (const f of batch) view = foldChatRun(view, f)
    return view === l.view ? l : { ...l, view }
  })
}

const applyFrame = (frame: ChatFrame, gen: number, deltas: DeltaQueue, track?: ChatSyncTracker): void => {
  if (frame.kind === "text" || frame.kind === "reasoning") {
    deltas.enqueue(frame, gen)
    return
  }
  deltas.flush()
  switch (frame.kind) {
    case "changed":
      for (const change of frame.changes) void refreshChange(change).catch(() => notify.error(t("common.loadFailed")))
      return
    case "created":
    case "synced":
      return // handled by follow, even after the reader leaves
    case "run":
      setLiveStructural({ runId: frame.runId, view: chatRunStart, asks: [] })
      if (registry.get(held)) busy(registry.get(held)!.id, true)
      return
    case "attach": {
      if (frame.turn) {
        landed()
        const h = registry.get(held)
        if (frame.turn.parent !== null && (!h || !h.log.nodes.has(frame.turn.parent))) track?.onAttachGap()
      }
      setLiveStructural(
        frame.runId === null && frame.turn === null
          ? null
          : {
              runId: frame.runId,
              view: { turn: frame.turn },
              asks: frame.runId === null ? [] : frame.asks.map((a) => ({ ...a, runId: frame.runId! })),
            },
      )
      return
    }
    case "ask":
      registry.update(liveRaw, (l) =>
        l && !l.asks.some((a) => a.ask === frame.ask)
          ? { ...l, asks: [...l.asks, { ask: frame.ask, runId: frame.runId, question: frame.question }] }
          : l,
      )
      return
    case "answered":
      registry.update(liveRaw, (l) => l && { ...l, asks: l.asks.filter((a) => a.ask !== frame.ask) })
      return
    case "error": {
      const { kind: _, ...f } = frame
      // The node already carries this run's fault. Reserve the page alert for errors without a turn.
      const turn = registry.get(liveRaw)?.view.turn
      if (turn?.status !== "failed" || !turn.fault) registry.set(failure, f)
      return
    }
    case "change": {
      let failed = false
      registry.update(held, (h) => {
        if (!h) return h
        let log = h.log
        try {
          log = L.apply(h.log, frame)
        } catch {
          // a change naming a node this reader never read: the read at the stream's end puts the log right
          failed = true
        }
        return { ...h, log, revision: frame.revision }
      })
      if (failed) track?.onApplyFailed()
      if (frame.node?.status === "pending") landed()
      checkRevision()
      updateLiveStructural((l) => l && { ...l, view: foldChatRun(l.view, frame) })
      return
    }
    case "tool-end":
      updateLiveStructural((l) => l && { ...l, view: foldChatRun(l.view, frame) })
      return
    default:
      registry.update(liveRaw, (l) => l && { ...l, view: foldChatRun(l.view, frame) })
  }
}

/** A stream read through to its end on the conversation now on the stage: its frames applied, then patched in place
 *  from the server's final `synced` frame on normal completion, or read whole on any error, gap, or missing sync.
 *  Lost when it ended before the server said so. */
const follow = async (
  start: (emit: (f: ChatFrame) => void, signal: AbortSignal) => Promise<boolean>,
  first?: Opening,
): Promise<void> => {
  activeDeltas?.cancel()
  reading?.abort()
  const ctl = new AbortController()
  reading = first ? null : ctl
  const gen = generation
  const deltas = createDeltaQueue((g) => !ctl.signal.aborted && mine(g), applyDeltaBatch)
  activeDeltas = deltas
  registry.set(lost, false)
  let ended = false
  let refusedOpening: ChatFailure | undefined
  const track = createChatSyncTracker()
  const emit = (frame: ChatFrame) => {
    if (ctl.signal.aborted) return
    track.observe(frame)
    if (first) {
      if (frame.kind === "error") refusedOpening = frame
      if (frame.kind === "created") {
        const { from, settings, opened } = first
        opening.delete(from)
        first = undefined
        const active = opened(frame.conversation)
        if (!active || !mine(gen)) {
          ctl.abort()
          // Switching away and back while awaiting creation lost the initial run frame.
          if (active) void activate(frame.conversation)
          return
        }
        reading = ctl
        registry.set(held, { id: frame.conversation, log: L.of<ChatTurn>(), revision: null, settings, inherited: null })
      }
    }
    if (mine(gen)) applyFrame(frame, gen, deltas, track)
  }
  try {
    ended = await start(emit, ctl.signal)
  } catch (e) {
    if (first) refusedOpening = failureOf(e)
    else if (!ctl.signal.aborted && mine(gen) && !registry.get(liveRaw)) {
      registry.set(failure, failureOf(e))
      track.markError()
      ended = true
    }
  } finally {
    if (reading === ctl) reading = null
    if (activeDeltas === deltas) activeDeltas = null
  }
  if (first) {
    deltas.cancel()
    opening.delete(first.from)
    if (returnDraft(first.from, first.line)) {
      registry.set(failure, refusedOpening ?? { code: "connectionLost", message: "" })
      setLiveStructural(null)
      registry.set(outgoing, null)
    }
    return
  }
  if (ctl.signal.aborted || !mine(gen)) {
    deltas.cancel()
    return
  }
  deltas.flush()
  if (!ended && registry.get(held) && registry.get(liveRaw)) {
    registry.set(lost, true)
    return
  }
  const h = registry.get(held)
  const refused = registry.get(outgoing)
  registry.set(outgoing, null)
  if (refused && h) refuseLine(h.id, refused)
  if (h && registry.get(liveRaw)) void firstTitle(h.id) // marked before the row says the run is over
  setLiveStructural(null)
  const synced = track.eligible(ended, h)
  if (synced) {
    const { chat, inherited } = synced
    registry.update(chatRows, (rows) => upsertChatRowIn(rows, chat))
    registry.update(held, (cur) =>
      cur && cur.id === chat.id
        ? { ...cur, settings: chat.settings, ...(inherited !== undefined && { inherited }) }
        : cur,
    )
    return sendNext()
  }
  if (h) busy(h.id, false)
  await Promise.all([h ? reread(h.id, gen) : undefined, fetchChats().catch(() => {})])
  if (mine(gen)) sendNext()
}
/** The run is over and read: the line that waited for it goes if its turn landed whole, else it stays, parked. */
const sendNext = (): void => {
  const h = registry.get(held)
  if (!h || registry.get(running)) return
  const last = registry.get(line).at(-1)?.status
  const next = takeNext(h.id, !registry.get(failure) && (last === "generated" || last === "supplied"))
  if (next) void sendLine(next)
}

/** The conversation on the stage as the server has it now. */
export const reread = async (id: StoryId, gen = generation): Promise<void> => {
  const tl = await wire.readChat(id).catch(() => null)
  if (tl && mine(gen) && registry.get(held)?.id === id) {
    registry.set(held, fromTimeline(id, tl))
    checkRevision()
  }
}

// ───────── The stage's conversation ─────────

/** The conversation a tab is on put on the stage: none, a draft (nothing to read), or one by id, read whole and, when
 *  a run may be on it, attached to. What was on the stage before lets go of its stream (its run goes on). */
export const activate = async (to: StoryId | "draft" | null, valid: () => boolean = () => true): Promise<void> => {
  const was = registry.get(held)
  if (to !== "draft" && to !== null && was?.id === to) return
  if (was) parkNext(was.id)
  const gen = ++generation
  activeDeltas?.cancel()
  activeDeltas = null
  reading?.abort()
  reading = null
  setLiveStructural(null)
  registry.set(failure, null)
  registry.set(lost, false)
  landed() // a line sent and left behind is the server's to settle
  registry.set(held, null)
  if (to === "draft") {
    const pending = opening.get(draftKeyOf(activeOf(registry.get(tabs))))
    if (pending) registry.set(outgoing, { line: pending.line, revising: null })
    return
  }
  if (to === null) return
  const tl = await wire.readChat(to).catch((e) => {
    if (mine(gen) && valid()) registry.set(failure, failureOf(e))
    return null
  })
  if (!tl || !mine(gen) || !valid()) return
  registry.set(held, fromTimeline(to, tl))
  checkRevision()
  busy(to, tl.chat.busy)
  if (tl.chat.busy || tl.nodes.some((n) => n.status === "pending"))
    void follow((emit, signal) => wire.attach(to, emit, signal))
}

/** The run in flight picked up again after a stream was lost. */
export const reattach = (): Promise<void> => {
  const h = registry.get(held)
  if (!h) return Promise.resolve()
  return follow(async (emit, signal) => {
    // A lost stream may have missed the change that added the pending node.
    const tl = await wire.readChat(h.id, signal)
    if (signal.aborted) return false
    registry.set(held, fromTimeline(h.id, tl))
    landed()
    checkRevision()
    return wire.attach(h.id, emit, signal)
  })
}

/** The first line: the conversation opened in one step on the draft's settings; `opened` names it the moment the
 *  server has (the tab moves onto it then), before its turn has answered. */
export const begin = (input: ChatInput, settings: ChatSettings, opened: (id: StoryId) => boolean): Promise<void> => {
  const from = draftKeyOf(activeOf(registry.get(tabs)))
  if (opening.has(from)) return Promise.resolve()
  clearHomeDraft(from)
  generation++
  activeDeltas?.cancel()
  activeDeltas = null
  registry.set(failure, null)
  setLiveStructural(null)
  registry.set(held, null)
  const s = storedChatSettings(settings)
  const first = { from, line: draftOf(input), settings: s, opened }
  opening.set(from, first)
  registry.set(outgoing, { line: first.line, revising: null })
  const body = { input, ...(Object.keys(s).length && { settings: s }), requestId: newId("chat") }
  return follow((emit, signal) => wire.openChat(body, emit, signal), first)
}

/** A command on the open conversation: a run it starts is followed here like any other. `apart`: a line that never was
 *  in the box, so sending it leaves the box alone. */
export const run = (cmd: ChatWireCommand, apart = false): Promise<void> => {
  const h = registry.get(held)
  if (!h) return Promise.resolve()
  registry.set(failure, null)
  if (cmd.kind === "send" || cmd.kind === "edit") {
    const sent = draftOf(cmd.input)
    registry.set(outgoing, apart ? { line: sent, revising: null } : takeOffLine(h.id, sent))
  }
  if (cmd.kind === "send") rowWith(h.id, (r) => ({ ...r, turns: r.turns + 1 })) // until the row is read again
  const guarded: ChatWireCommand =
    h.revision === null || cmd.expectedRevision !== undefined ? cmd : { ...cmd, expectedRevision: h.revision }
  return follow((emit, signal) => wire.command(h.id, guarded, emit, signal))
}

/** The line that waited, on its way. Beside the workshop the card there is saved first; when that failed, or the reader
 *  left meanwhile, the line is the conversation's unsent one again. */
export const sendLine = async (line: ChatDraft): Promise<void> => {
  const [id, saved] = [registry.get(held)?.id, flushDesk()]
  if (saved && id !== undefined) {
    const sent = { line, revising: null }
    registry.set(outgoing, sent)
    if (!(await saved) || registry.get(outgoing) !== sent) {
      registry.update(outgoing, (o) => (o === sent ? null : o))
      return refuseLine(id, sent)
    }
  }
  return run({ kind: "send", input: inputOf(line) }, true)
}

export const stop = async (): Promise<void> => {
  const h = registry.get(held)
  if (!h) return
  parkNext(h.id)
  await wire.stop(h.id, registry.get(live)?.runId ?? undefined)
}

/** The player's answer to a question the run has open; the question leaves once the run says it was answered. */
export const answer = async (a: Ask, reply: ChatAnswer): Promise<void> => {
  const h = registry.get(held)
  if (!h) return
  await wire.answer(h.id, { runId: a.runId, ask: a.ask, ...reply })
}

/** A change of the open conversation's own (a name, a star, its settings), decided on the revision last read; its row
 *  comes back into the listing, and its settings onto the stage. A refusal reads the conversation again. */
export const change = async (id: StoryId, c: wire.ChatChange): Promise<void> => {
  const h = registry.get(held)
  const onStage = h?.id === id
  const guarded = c.settings && onStage && h.revision !== null ? { ...c, expectedRevision: h.revision } : c
  try {
    const { chat, revision } = await wire.patchChat(id, guarded)
    rowWith(id, (r) => ({ ...chat, busy: r.busy }))
    if (registry.get(held)?.id === id) registry.update(held, (x) => x && { ...x, settings: chat.settings, revision })
  } catch (e) {
    if (onStage) await reread(id)
    throw e
  }
}
