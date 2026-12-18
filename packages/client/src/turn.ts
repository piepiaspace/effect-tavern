import type { Input } from "@effect-tavern/runtime/src/journal.ts"
import type { ProductId, ResourceId, RunId } from "@effect-tavern/runtime/src/ids.ts"
import type { PostStageId } from "@effect-tavern/runtime/src/stage-state.ts"
import { emptyDraft, type DraftModel, inputOf, composition, revising, withdraw } from "./composition.ts"
// The turn in flight (GLOSSARY Turn / Stop): the actions by
// node id, plus stop, attach and abandon. Each one sends through the wire and lets the stream land it (playout.ts
// `apply`); the ones a player's line or prose starts (act, swipe, reword, edit, keep) first put a draft under the
// node's parent. The turn is the server's: a stream is only this client reading it. Stop asks the server (`POST
// /stop`), which decides, and ends the whole turn in every stage: before the turn's node is written (it is, before any
// model is asked) the turn is withdrawn (the line back in its box, the stream ends empty), after it the prose halts and
// the `stopped` node comes down the same stream, and a later stage is cut where it is (nothing after it runs). A node
// that failed, or stopped before any prose, narrates again in place (`retry`) while nothing follows it. Stop, and a skip in flight, name the run
// (run-id.ts: the id its server gives first on its stream); one pressed before that waits for it. A skip of a stage running now
// (`skipStage`) is not an action of its own: it goes to the turn in flight, which writes it on its own stream. Attach picks up a turn already in flight on a
// story the client lands on (its draft, then its events). Abandon is the story switch's: the client stops reading and
// drops the draft; the turn runs on, on the server, and is there to attach to when the player comes back.
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import type { LogicTrigger, SessionCommand } from "@effect-tavern/runtime/src/session-command.ts"
import { whenActive as watched } from "./host.ts"
import { answered, grew } from "./turn-landed.ts"
import { known, run } from "./run-id.ts"
import { make, registry } from "./atom.ts"
import { t } from "./i18n.ts"
import { notify } from "./toast.ts"
import { card } from "./card-view.ts"
import { clear, dismiss, apply, flushPlayout, discardQueuedProse, running, settle } from "./playout.ts"
import { demanded, draft, error, type Id, log, lost, markOptimisticCheckout, runNode, working } from "./turn-state.ts"
import { prose } from "./reading-line.ts"
import { preparing } from "./library.ts"
import * as wire from "./wire.ts"

export interface Transport {
  send: (action: SessionCommand, ends: wire.Ends) => () => void // returns what closes the stream
  attach: (ends: wire.Ends) => () => void // the turn in flight, if any; returns what closes the stream
  stop: (runId?: RunId) => Promise<"withdrawn" | "halted" | null> // the run named, or whatever runs now
  nodes?: () => Promise<void> // the story's timeline read again (wire.ts `fetchNodes`)
  whenActive?: (go: () => void) => () => void // `go` once the page is watched (host.ts); returns what calls it off
  notifyError?: (msg: string) => void
  notifyInfo?: (msg: string) => void
}

// A lost stream (wire.ts `Ends`: the transport failed, typically the phone put in the background) is a lost
// connection, not a failed turn: the draft and the line stay as they are, and once the page is active again (at once
// when it is) the story is read again the way landing on it reads it, its timeline and then the turn in flight
// (`reconnect`). That finds the turn running (its stream resumes), landed (its node shows), failed while nobody heard
// (its error, as any), or none of these (the turn did not finish: the failed turn's ghost, its line back). Landed is a
// node under the draft's parent that the timeline did not hold when the turn began: that timeline is taken once, when
// the action is sent or the turn first attached, and never again by a reconnect (one that read the landed node and
// then failed to attach must not make it the turn's "before"). One try:
// when reading fails, or the re-attached stream breaks before its first event, the draft says the connection is lost,
// with a retry (`lost`). Nothing here sends the action again.
// An action with no draft (a theater product asked for, a record or passage run again or skipped, an opening, a
// checkout, a field set) is read again the same way: the server may have done it meanwhile, and what it did shows
// (`answered`). It has no draft to hold the "connection lost" line, so it ends where its errors are drawn (`<Demand>`,
// the settlement's row): reading failed is `connectionLost`, done neither nor running is `unfinished`. `lost` is a
// draft's alone.
/** A story is being opened (reading.ts): the one before is still drawn, the composer is the next one's already. Nothing
 *  is sent meanwhile, since it would go to the one left; the line stays in the box. */
export const opening = make(false)

export const createTurn = ({
  send,
  attach,
  stop,
  nodes = wire.fetchNodes,
  whenActive = watched,
  notifyError,
  notifyInfo,
}: Transport) => {
  let streams: (() => void)[] = [] // every response this story opened: what a story switch closes
  let era = 0 // a story left, or a new action sent: a reconnect begun before it lands nothing
  let waiting: (() => void) | undefined // a reconnect waiting for the page to be active
  let before: L.Log<Node> | null = null // the timeline as it stood when the turn in flight began or was first attached
  let asked: SessionCommand | undefined // the action that began it, when this client sent it (none for one attached on landing)
  const stoppingPreparation = make<symbol | null>(null)
  // A stop on its way: a stream that ends meanwhile may be its withdrawal (the server ends the stream empty), so it is
  // read again only once the stop is answered and did not withdraw the turn.
  let stopping: object | undefined
  let missed = false
  let reconnecting = false
  let pendingCheckout: { baseHead: Id | null; targetHead: Id | null; unsub: () => void } | undefined
  const clearCheckout = () => {
    pendingCheckout?.unsub()
    pendingCheckout = undefined
  }
  const quiet = () => {
    era++
    reconnecting = false
    waiting?.()
    waiting = undefined
  }
  /** A stream broke: once the page is active, the story read again (one reconnect waits at a time). */
  const cut = () => {
    if (stopping) return void (missed = true)
    if (waiting) return
    const mine = era
    waiting = whenActive(() => {
      waiting = undefined
      if (mine === era) void reconnect()
    })
  }
  const learn = (id: RunId) => registry.set(run, id)
  const ends: wire.Ends = { lost: cut, run: learn }
  /** The timeline read again, then the turn in flight attached; no turn in flight: the timeline read once more (it may
   *  have landed between the two reads) and the draft settled by what it holds. */
  const reconnect = async (): Promise<void> => {
    quiet() // one reconnect at a time: an earlier one still reading lands nothing
    // one stream reads the turn after this, the one attached here (emptied in place: a stop in flight is still this
    // story's)
    for (const close of streams.splice(0)) close()
    const mine = era
    reconnecting = true
    before ??= registry.get(log) // none taken (a retry with no turn begun here): the timeline as it stands
    const failed = () => {
      if (mine !== era) return
      reconnecting = false
      if (registry.get(draft)) {
        discardQueuedProse()
        registry.set(lost, true)
      } else apply({ kind: "error", code: "connectionLost", message: "" })
    }
    registry.set(lost, false)
    try {
      await nodes()
    } catch {
      return failed()
    }
    if (mine !== era) return
    const over = async () => {
      try {
        await nodes()
      } catch {
        return failed()
      }
      if (mine !== era) return
      reconnecting = false
      const [was, a, d] = [before!, asked, registry.get(draft)]
      ;[before, asked] = [null, undefined] // the turn is over either way
      // a draft's turn: its node under the draft's parent (a narration again in place: that node's prose); none: what
      // its action does (one attached on landing that had none is shown as the timeline now stands)
      if (a?.kind === "runStage" ? answered(a, was) : d ? grew(was, d.parent) : !a || answered(a, was)) {
        clearCheckout()
        settle(!!d)
        running(null)
      } else apply({ kind: "error", code: "unfinished", message: "" }) // the ghost and its line back, as a failed turn
    }
    streams.push(attach({ lost: (heard) => (heard ? cut() : failed()), idle: () => void over(), run: learn }))
  }
  const go = (action: SessionCommand, snap: L.Log<Node> = registry.get(log), onDone?: (err?: string) => void) => {
    if (registry.get(opening)) return onDone?.("aborted")
    if (action.kind !== "checkout") clearCheckout()
    quiet() // this stream is the story's now: a reconnect for an older one would attach to it a second time
    registry.set(run, null)
    before = snap
    asked = action
    registry.set(demanded, action.kind === "runStage" && action.stage === "theater" ? action.node : null)
    registry.set(runNode, action.kind === "runStage" || action.kind === "skipStage" ? action.node : null)
    const mine = era
    const baseEnds: wire.Ends =
      action.kind === "runStage" && action.stage === "polish"
        ? {
            ...ends,
            done: () => {
              if (mine !== era || registry.get(error)) return
              const prev = snap.nodes.get(action.node)?.prose
              const next = registry.get(log).nodes.get(action.node)?.prose
              if (prev !== undefined && next === prev) notifyInfo?.(t("readings.polishUnchanged"))
            },
          }
        : ends
    const streamEnds: wire.Ends = onDone
      ? {
          run: learn,
          lost: (heard) => {
            baseEnds.lost?.(heard)
            onDone("connection-lost")
          },
          fail: (message) => {
            baseEnds.fail?.(message)
            onDone(message)
          },
          done: () => {
            flushPlayout()
            baseEnds.done?.()
            const err = registry.get(error)
            onDone(err ? err.message : undefined)
          },
        }
      : baseEnds
    streams.push(send(action, streamEnds))
  }
  const awaitAction = (run: (done: (err?: string) => void) => void, signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"))
        return
      }
      let settled = false
      const finish = (err?: string) => {
        if (settled) return
        settled = true
        signal?.removeEventListener("abort", onAbort)
        if (err) reject(new Error(err))
        else resolve()
      }
      const onAbort = () => finish("aborted")
      signal?.addEventListener("abort", onAbort, { once: true })
      run(finish)
    })
  /** A draft under `parent`, then the action. `text`: an edit's draft is the player's prose, shown while
   *  record runs over it. A fresh line (an act, a revised line) is nowhere else: a failed turn puts it back in the box. */
  const start = (
    parent: Id | null,
    input: Input,
    action: SessionCommand,
    text = "",
    submitted?: DraftModel,
    onDone?: (err?: string) => void,
  ) => {
    if (registry.get(opening)) return onDone?.("aborted")
    registry.set(error, null)
    registry.set(draft, {
      parent,
      input,
      text,
      composition: submitted,
      invocations:
        submitted?.invocations ??
        ("node" in action && action.node !== null ? registry.get(log).nodes.get(action.node)?.invocations : undefined),
      fresh: action.kind === "advance" || registry.get(revising) !== null,
    })
    go(action, undefined, onDone)
  }
  const node = (id: Id) => L.get(registry.get(log), id)
  /** The revised input (the invoke kept, a cleared note gone) and the node it revises. */
  const revised = (text: string, note: string, selected: readonly ResourceId[]) => {
    const n = node(registry.get(revising)!.node)
    const { note: _, invoke: __, ...kept } = n.input
    return { n, input: { ...kept, ...inputOf(text, note), ...(selected.length ? { invoke: selected } : {}) } }
  }
  return {
    /** The player's line (and note) as a new turn under head; revising, beside the revised one under the same parent. */
    act: (): void => {
      if (registry.get(opening)) return
      const submitted = registry.get(composition)
      const text = submitted.text.trim()
      const note = submitted.note.trim()
      const selected = submitted.invocations.map((i) => i.resourceId)
      registry.set(composition, emptyDraft())
      if (registry.get(revising)) {
        const { n, input } = revised(text, note, selected)
        return start(n.parent, input, { kind: "advance", parent: n.parent, input }, "", submitted)
      }
      const input = { ...inputOf(text, note), ...(selected.length ? { invoke: selected } : {}) }
      start(registry.get(log).head, input, { kind: "advance", input }, "", submitted) // under head: the server knows where that is
    },
    /** The story starts from an opening (none on the card: an empty line, the player's first words start it). The
     *  caller (pages.ts `begin`) goes to the reader once it is there: this module sits under pages.ts and moves no page. */
    greet: (index?: number): void => {
      registry.set(composition, emptyDraft()) // the old story's invoke and error do not carry into a new one
      registry.set(error, null)
      if (registry.get(card)?.greetings.length) go({ kind: "greet", ...(index !== undefined && { greeting: index }) })
    },
    /** Head to a version's newest leaf (the server moves it), or an empty line. */
    checkout: (id: Id | null): void => {
      if (registry.get(opening)) return
      const prev = registry.get(log)
      const baseHead = pendingCheckout ? pendingCheckout.baseHead : prev.head
      if (pendingCheckout) {
        clearCheckout()
        streams.splice(0).forEach((s) => s())
      }
      // Clear any failed ghost before resetting `error`, or `working()` (drafting && !error) would revive it.
      if (registry.get(draft) && registry.get(error)) dismiss()
      else registry.set(error, null)
      const next = id === null ? L.apply(prev, { head: null }) : prev.nodes.has(id) ? L.checkout(prev, id)[0] : null
      const optimistic = next && next.head !== prev.head ? next : null
      if (optimistic) {
        markOptimisticCheckout(optimistic)
        registry.set(log, optimistic)
      }
      go({ kind: "checkout", node: id }, prev)
      if (!optimistic && baseHead === prev.head) return
      const targetHead = optimistic ? optimistic.head : prev.head
      const failedMsg = t("common.actionFailed")
      const unsubErr = registry.subscribe(error, (err) => {
        if (!err || !pendingCheckout) return
        clearCheckout()
        const cur = registry.get(log)
        if (cur.head === targetHead && (baseHead === null || cur.nodes.has(baseHead))) {
          registry.set(log, L.apply(cur, { head: baseHead }))
        }
        registry.set(error, null)
        notifyError?.(failedMsg)
      })
      const unsubLog = registry.subscribe(log, (cur) => {
        if (!reconnecting && cur !== optimistic) clearCheckout()
      })
      pendingCheckout = {
        baseHead,
        targetHead,
        unsub: () => {
          unsubErr()
          unsubLog()
        },
      }
    },
    swipe: (id: Id): void => {
      const n = node(id)
      start(n.parent, n.input, { kind: "swipe", node: id })
    },
    reword: (id: Id, note?: string): void => {
      const n = node(id)
      const input = { ...n.input, note: [n.input.note, note].filter(Boolean).join("\n") || undefined } // joined as the session joins it
      start(n.parent, input, { kind: "reword", node: id, ...(note !== undefined && { note }) })
    },
    /** The prose rewritten by the player: record runs over it, nothing is narrated. */
    edit: (id: Id, text: string): void => {
      const n = node(id)
      start(n.parent, n.input, { kind: "edit", node: id, text }, text)
    },
    /** The revised line sent with the prose kept: a sibling whose record is redone over the same prose. */
    keep: (): void => {
      if (registry.get(opening)) return
      const submitted = registry.get(composition)
      const rawText = submitted.text.trim()
      const rawNote = submitted.note.trim()
      registry.set(composition, emptyDraft())
      const { n, input } = revised(
        rawText,
        rawNote,
        submitted.invocations.map((i) => i.resourceId),
      )
      start(n.parent, input, { kind: "edit", node: n.id, input }, prose(n), submitted)
    },
    /** A node that failed, or stopped before any prose, narrated again in place on the pre and plan it keeps (its
     *  verdict never rolled again): its draft streams over it, and the stages after the prose follow. */
    retry: (id: Id, signal?: AbortSignal): Promise<void> =>
      awaitAction((done) => {
        const n = node(id)
        start(n.parent, n.input, { kind: "runStage", node: id, stage: "narrate" }, "", undefined, done)
      }, signal),
    /** Run one post stage on this node. */
    runStage: (id: Id, stage: PostStageId): void => {
      registry.set(error, null)
      go({ kind: "runStage", node: id, stage })
    },
    /** A node's stage declined: while the turn in flight runs it, that stage alone is cut (the turn writes it and goes
     *  on); otherwise it is written skipped now. */
    skipStage: (id: Id, stage: PostStageId): void => {
      registry.set(error, null)
      if (!registry.get(working)) return go({ kind: "skipStage", node: id, stage })
      const mine = streams
      const skip = (runId: RunId | null) => {
        if (runId !== null && streams === mine) streams.push(send({ kind: "skipStage", node: id, stage, runId }, {}))
      }
      const named = known()
      if (named instanceof Promise) void named.then(skip)
      else skip(named)
    },
    setField: (id: Id, patches: Extract<SessionCommand, { kind: "setField" }>["patches"]): void =>
      go({ kind: "setField", node: id, patches }),
    /** A move through the card's code on a node, in place (a view's `tavern.act`). */
    amendAct: (id: Id, action: LogicTrigger, signal?: AbortSignal): Promise<void> =>
      awaitAction((done) => go({ kind: "amendAct", node: id, action }, undefined, done), signal),
    sendAction: (input: Input, signal?: AbortSignal): Promise<void> =>
      awaitAction(
        (done) => start(registry.get(log).head, input, { kind: "advance", input }, "", undefined, done),
        signal,
      ),
    /** One 小剧场 asked for over a node's scene: a record call, the answer kept on the node, no turn and no draft. */
    demand: (id: Id, product: ProductId): void => {
      registry.set(error, null)
      go({ kind: "runStage", node: id, stage: "theater", product })
    },
    demandAsync: (id: Id, product: ProductId, signal?: AbortSignal): Promise<void> =>
      awaitAction((done) => {
        registry.set(error, null)
        go({ kind: "runStage", node: id, stage: "theater", product }, undefined, done)
      }, signal),
    stoppingPreparation,
    stop: async (): Promise<void> => {
      if (!registry.get(working)) {
        if (registry.get(preparing) === undefined || registry.get(stoppingPreparation)) return
        const request = Symbol()
        registry.set(stoppingPreparation, request)
        try {
          await stop()
          await wire.fetchStories()
        } catch {
          if (registry.get(stoppingPreparation) === request) notifyError?.(t("common.actionFailed"))
        } finally {
          if (registry.get(stoppingPreparation) === request) registry.set(stoppingPreparation, null)
        }
        return
      }
      const mine = streams
      const asking = (stopping = {})
      let how: Awaited<ReturnType<typeof stop>> | "undelivered"
      try {
        const named = known()
        const id = named instanceof Promise ? await named : named
        how = id === null ? null : await stop(id)
      } catch {
        how = "undelivered" // no answer (offline), or refused: the turn runs on, on the server
      } finally {
        if (stopping === asking) stopping = undefined
      }
      if (streams !== mine) return // abandon left this story while its stop was in flight
      const late = missed
      missed = false
      // Not stopped, so not shown stopped. Lost already: it stays so, the line and its retry. Otherwise the story is
      // read again as for a lost stream: the turn found running streams on (the stop key live again), and a reading
      // that fails too is the "connection lost" line.
      if (how === "undelivered") return registry.get(lost) ? undefined : reconnect()
      if (how === "withdrawn") {
        quiet()
        for (const close of streams) close() // the turn is gone: nothing late on its stream lands after the clear
        streams = []
        withdraw()
        running(null) // no node or error will come down the stream to say the turn is over
        return clear() // the revision, if any, stays: its line is back in the box under it
      }
      // the stream was lost: the stop got through, so the story is read again for what it did
      if (registry.get(lost)) return reconnect()
      if (late) cut() // it ended while the stop was on its way, and the turn was not withdrawn
      // halted: the turn ends on the server at once; its stopped node, if the prose had begun, comes down the stream
    },
    /** Landing on a story: the turn already in flight there, if any, drawn as it stands and read to its end. */
    attach: (): void => {
      registry.set(run, null)
      before = registry.get(log)
      asked = undefined
      streams.push(attach(ends))
    },
    /** The "connection lost" line's retry: the story read again, as when the page came back. */
    reconnect,
    /** Another story: this client stops reading the old one's streams and drops its draft, nothing withdrawn. */
    abandon: (): void => {
      clearCheckout()
      quiet()
      registry.set(stoppingPreparation, null)
      ;[before, asked, stopping, missed] = [null, undefined, undefined, false]
      registry.set(run, null)
      for (const close of streams) close()
      streams = []
      settle() // the revision and the error were the old story's too
    },
  }
}
export type Turn = ReturnType<typeof createTurn>

export const turn: Turn = createTurn({
  send: wire.send,
  attach: wire.attach,
  stop: wire.stop,
  notifyError: (msg) => notify.error(msg),
  notifyInfo: (msg) => notify.info(msg),
})
