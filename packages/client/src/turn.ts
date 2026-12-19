import type { Input } from "@effect-tavern/runtime/src/journal.ts"
import type { ProductId, ResourceId, RunId } from "@effect-tavern/runtime/src/ids.ts"
import type { PostStageId } from "@effect-tavern/runtime/src/stage-state.ts"
import { emptyDraft, type DraftModel, inputOf, composition, revising, withdraw } from "./composition.ts"
// The server owns each turn. This client sends actions and applies its stream (playout.ts). Prose actions put a draft
// under the node's parent. Stop withdraws before a node is written, halts prose after, or cuts a later stage. Attach
// reads a running turn, while abandon drops this client's draft when switching stories. Stop and skip name the run.
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import type { WireCommand } from "@effect-tavern/runtime/src/session-command.ts"
import { whenActive as watched } from "./host.ts"
import { answered, grew } from "./turn-landed.ts"
import { known, run } from "./run-id.ts"
import { make, registry } from "./atom.ts"
import { t } from "./i18n.ts"
import { notify } from "./toast.ts"
import { card } from "./card-view.ts"
import { clear, dismiss, apply, flushPlayout, discardQueuedProse, running, settle } from "./playout.ts"
import {
  clearCheckoutTarget,
  demanded,
  draft,
  error,
  type Id,
  log,
  lost,
  markOptimisticCheckout,
  runNode,
  working,
} from "./turn-state.ts"
import { prose } from "./reading-line.ts"
import { preparing } from "./library.ts"
import * as wire from "./wire.ts"
import type { Transport } from "./turn-transport.ts"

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
/** A command's end as its sender hears it: its failure's message and code, or none. */
type Done = (err?: string, code?: string) => void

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
  let asked: WireCommand | undefined // the action that began it, when this client sent it (none for one attached on landing)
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
  const go = (action: WireCommand, snap: L.Log<Node> = registry.get(log), onDone?: Done) => {
    if (registry.get(opening)) return onDone?.("aborted")
    if (action.kind !== "checkout") clearCheckout()
    if (action.kind !== "checkout") clearCheckoutTarget()
    quiet() // this stream is the story's now: a reconnect for an older one would attach to it a second time
    registry.set(run, null)
    before = snap
    asked = action
    // the node it is about as this client holds the story, for the reader to light; the server resolves its own
    const about = "node" in action ? (action.node === undefined ? snap.head : action.node) : null
    registry.set(demanded, action.kind === "runStage" && action.stage === "theater" ? about : null)
    registry.set(runNode, action.kind === "runStage" || action.kind === "skipStage" ? about : null)
    const mine = era
    const baseEnds: wire.Ends =
      action.kind === "runStage" && action.stage === "polish"
        ? {
            ...ends,
            done: () => {
              if (mine !== era || registry.get(error)) return
              const prev = about === null ? undefined : snap.nodes.get(about)?.prose
              const next = about === null ? undefined : registry.get(log).nodes.get(about)?.prose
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
          fail: (message, code) => {
            baseEnds.fail?.(message, code)
            // refused as stale, nothing ran: what this action put up comes down with it
            if (code === "stale-revision") {
              ;[before, asked] = [null, undefined]
              clear()
            }
            onDone(message, code)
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
  /** Head to a version's newest leaf (the server moves it), or an empty line: the reader's key or a view's command,
   *  with the revision that command was decided on. */
  const checkout = (id: Id | null, done?: Done, expectedRevision?: WireCommand["expectedRevision"]): void => {
    if (registry.get(opening)) return done?.("aborted")
    clearCheckoutTarget()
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
    go({ kind: "checkout", node: id, ...(expectedRevision !== undefined && { expectedRevision }) }, prev, done)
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
    const unsub = () => {
      unsubErr()
      unsubLog()
    }
    pendingCheckout = { baseHead, targetHead, unsub }
  }
  const awaitAction = (run: (done: Done) => void, signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"))
        return
      }
      let settled = false
      const finish = (err?: string, code?: string) => {
        if (settled) return
        settled = true
        signal?.removeEventListener("abort", onAbort)
        if (err) reject(Object.assign(new Error(err), code !== undefined ? { code } : {}))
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
    action: WireCommand,
    text = "",
    submitted?: DraftModel,
    onDone?: Done,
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
        ("node" in action && action.node != null ? registry.get(log).nodes.get(action.node)?.invocations : undefined),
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
    checkout: (id: Id | null): void => checkout(id),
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
    setField: (id: Id, patches: Extract<WireCommand, { kind: "setField" }>["patches"]): void =>
      go({ kind: "setField", node: id, patches }),
    /** One command as a caller sends it (a view's `tavern.perform` and its sugar), sent as it is: the node it leaves
     *  out and the revision it names are the server's to resolve and check (a stale one comes back `stale-revision`).
     *  A line or prose puts up its draft first, as the reader's keys do, when this client holds the node it goes under.
     *  Resolves once the command's stream has ended, rejects with its failure (its `code`). */
    perform: (a: WireCommand, signal?: AbortSignal): Promise<void> =>
      awaitAction((done) => {
        registry.set(error, null)
        const l = registry.get(log)
        const at = "node" in a ? (a.node === undefined ? l.head : a.node) : null
        const n = at === null ? undefined : l.nodes.get(at)
        const draft = (input: (n: Node) => Input, text: (n: Node) => string = () => "") =>
          n ? start(n.parent, input(n), a, text(n), undefined, done) : go(a, l, done)
        switch (a.kind) {
          case "advance":
            return a.input
              ? start(a.parent === undefined ? l.head : a.parent, a.input, a, "", undefined, done)
              : go(a, l, done)
          case "checkout":
            return checkout(a.node, done, a.expectedRevision)
          case "swipe":
            return draft((n) => n.input)
          case "reword":
            return draft((n) => ({ ...n.input, note: [n.input.note, a.note].filter(Boolean).join("\n") || undefined }))
          case "edit":
            return draft(
              (n) => a.input ?? n.input,
              (n) => a.text ?? prose(n),
            )
          case "runStage":
            return a.stage === "narrate" ? draft((n) => n.input) : go(a, l, done)
          case "skipStage": {
            if (!registry.get(working)) return go(a, l, done)
            const named = known()
            const skip = (runId: RunId | null) =>
              runId === null ? done() : streams.push(send({ ...a, runId }, { fail: done, done: () => done() }))
            return void (named instanceof Promise ? named.then(skip) : skip(named))
          }
          default:
            return go(a, l, done)
        }
      }, signal),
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
    /** The player's Stop: the run in flight, or none, the background preparation; naming a run, that run or nothing. */
    stop: async (runId?: RunId): Promise<void> => {
      if (!registry.get(working)) {
        if (runId !== undefined) return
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
        const named = runId ?? known()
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
    abandon: (): void => {
      clearCheckout()
      quiet()
      registry.set(stoppingPreparation, null)
      ;[before, asked, stopping, missed] = [null, undefined, undefined, false]
      registry.set(run, null)
      for (const close of streams) close()
      streams = []
      settle() // the revision and the error were the old story's too
      clearCheckoutTarget()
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
