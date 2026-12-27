import { RunId } from "./ids.ts"
import { makeRunSignal, type RunSignal } from "./run-signal.ts"
import { Cause, Deferred, Effect, Exit, FiberHandle, Option, Queue, Schema, Scope, Stream } from "effect"
// The run in flight on one conversation (an RP story, a free chat; later an MCP request driving either), owned by the
// conversation's holder (the server's library.ts, the SDK's session), never by a response. One run at a time: a second
// `begin` while one runs is `Busy` (the wire's 409). The run is an adapter's `(command, signal) => Stream`, run to its
// end whether anyone listens or not; each event is folded into the run's snapshot by the adapter's pure `reduce`, then
// broadcast, one private Queue per subscriber. A response is only a subscriber, and closing it stops nothing.
// Each run has an id (`RunId`, minted here, never stored): its starter reads it first on its stream, a late subscriber
// with its snapshot, and a stop, a cut or an answer that names it reaches that run or nothing (one that ended, or the
// next, is left alone). `stop` is the player's and ends the whole run: before the run has written anything (the
// adapter's `written`, read at the stop from the store itself, ahead of the events that report the write) the run is
// interrupted and leaves nothing ("withdrawn"); after, the signal stops it ("halted") and the run, still holding the
// conversation until its fiber ends, writes its own end. `attach` is the late subscriber's: the snapshot and the
// questions open, then live events. A failure nobody heard reaches the next attach (its snapshot, then the fault); a
// new run clears it. A question the run asks (run-signal.ts `ask`) goes to the subscribers that answer. Asked when
// none is subscribed (headless, a log, an MCP caller that cannot be asked), it is answered none at once: fail closed.
// Asked while one is, it stays open, carried by every attach, until one answers it or the run stops or ends (none is
// the answer then): a phone's stream dropping mid-question denies nothing, and the next attach carries the question. What a conversation keeps doing between runs (an RP story's dream and motifs) is its
// adapter's, beside the gate (`ended` tells it how each run ended).

/** A second run while one holds the conversation: one run at a time. */
export class Busy extends Schema.TaggedError<Busy>()("tavern/Busy", {}) {
  readonly code = "busy" as const
  override get message() {
    return "busy: a run is in flight"
  }
}

/** A cut, an answer or a follow that names a run no longer in flight (or never was): nothing is done and nothing
 *  failed (the wire's 204). */
export class RunOver extends Schema.TaggedError<RunOver>()("tavern/RunOver", {}) {
  override get message() {
    return "the run named is not in flight"
  }
}

/** The first event a run's starter reads. */
export type RunStarted = { readonly kind: "run"; readonly runId: RunId }
/** A question open on the run, by its id. */
export type OpenAsk<Q> = { readonly ask: string; readonly question: Q }
/** A question asked, and a question closed: `answered` false when nobody answered it. None for a run that asks none. */
export type AskEvent<Q> = [Q] extends [never]
  ? never
  : | ({ readonly kind: "ask"; readonly runId: RunId } & OpenAsk<Q>)
    | { readonly kind: "answered"; readonly runId: RunId; readonly ask: string; readonly answered: boolean }
/** What a subscriber reads: the run's id first (its starter's), the run's events and questions, the fault last. */
export type GateOut<Ev, Fault, Q = never> = Ev | RunStarted | Fault | AskEvent<Q>

/** How a run ended: ran out unstopped; ended after a stop reached it; failed; withdrawn by a stop before it wrote
 *  anything; aborted by its holder (the conversation removed, the holder closed). */
export type RunEnd = "done" | "halted" | "failed" | "withdrawn" | "aborted"

export interface RunAdapter<Cmd, Ev, Snap, Fault, S, Q = never, A = never> {
  /** The signal as the run hears it. On removal or shutdown, aborted() is true before Stop wakes any writer. */
  readonly signal: (signal: RunSignal<Q, A>, aborted: () => boolean) => S
  /** The run: the command's events, hearing the player through `signal`. */
  readonly run: (command: Cmd, signal: S) => Stream.Stream<Ev, unknown>
  /** The snapshot a run begins from, read as it begins. */
  readonly initial: (command: Cmd) => Snap
  /** Pure: the snapshot after one of the run's events. */
  readonly reduce: (snapshot: Snap, event: Ev) => Snap
  /** Read as the run begins; the probe it answers says, at a stop, whether the run has written anything yet (a stop
   *  then halts it), from the store itself, never from the events (a write may not have reached `reduce`). */
  readonly written: (command: Cmd) => () => boolean
  /** The event a failure is read as, under the snapshot it failed in. */
  readonly fault: (snapshot: Snap, at: number, cause: Cause.Cause<unknown>) => Fault
  /** Refuse an answer that does not fit this question without consuming the ask. */
  readonly accepts?: (question: Q, answer: A) => boolean
  /** The run is over and no longer the conversation's, its subscribers' streams ended: what came of it. */
  readonly ended?: (command: Cmd, end: RunEnd, snapshot: Snap) => void
}

/** What `attach` answers: the run in flight's id, snapshot and open questions with its live events, or, with no run,
 *  a failure nobody heard (no id, the snapshot it failed in, then the fault). */
export interface Attached<Snap, Out, Q> {
  readonly runId: RunId | null
  readonly snapshot: Snap
  readonly asks: readonly OpenAsk<Q>[]
  readonly detach: () => void
  readonly events: Stream.Stream<Out>
}

/** A subscription: `answers` when this subscriber answers the run's questions (a player's client; not a log, not an
 *  MCP caller that cannot be asked). */
export interface Subscribing {
  readonly answers?: boolean
}

interface Run<Cmd, Snap, Out, Q, A> {
  readonly id: RunId
  readonly command: Cmd
  snapshot: Snap
  readonly written: () => boolean
  readonly stop: () => boolean
  readonly send: (address: string) => boolean
  readonly subs: Map<Queue.Queue<Out, Cause.Done>, boolean>
  waitMs: number
  answerers: number
  readonly interactive: boolean
  /** Set by the holder as it ends the run itself (a stop before any write, an abort), before the stop reaches the run:
   *  a run may hear its stop and end in the same step. */
  ending?: "withdrawn" | "aborted"
  readonly asks: Map<
    string,
    { readonly started: number; readonly question: Q; readonly answer: Deferred.Deferred<Option.Option<A>> }
  >
  over: boolean
}

export const SUBSCRIBER_QUEUE_CAPACITY = 2048

export const makeRunGate = <Cmd, Ev, Snap, Fault, S, Q = never, A = never>(
  adapter: RunAdapter<Cmd, Ev, Snap, Fault, S, Q, A>,
  settled: () => void = () => {}, // the conversation may be idle now: its run ended, or its unheard failure was heard
  { subscriberCapacity = SUBSCRIBER_QUEUE_CAPACITY }: { readonly subscriberCapacity?: number } = {},
) => {
  const queueCapacity = Math.max(1, subscriberCapacity)
  type Out = GateOut<Ev, Fault, Q>
  type R = Run<Cmd, Snap, Out, Q, A>
  const scope = Effect.runSync(Scope.make())
  const handle = Effect.runSync(FiberHandle.make<void, never>().pipe(Scope.provide(scope)))
  let run: R | undefined
  let failed: { readonly snapshot: Snap; readonly fault: Fault } | undefined
  let asked = 0
  /** Offered to every subscriber still there; how many took it. A stalled subscriber whose bounded queue is full is
   *  evicted and shut down without blocking the producer or healthy subscribers; its client recovers via reconnect. */
  const broadcast = (r: R, e: Out) => {
    let heard = 0
    for (const q of r.subs.keys()) {
      if (Queue.offerUnsafe(q, e)) heard++
      else evict(r, q)
    }
    return heard
  }
  const settle = (r: R, ask: string, answer: Option.Option<A>) => {
    const open = r.asks.get(ask)
    if (!open) return false
    if (Option.isSome(answer) && adapter.accepts && !adapter.accepts(open.question, answer.value)) return false
    r.waitMs += performance.now() - open.started
    r.asks.delete(ask)
    Deferred.doneUnsafe(open.answer, Exit.succeed(answer))
    broadcast(r, { kind: "answered", runId: r.id, ask, answered: Option.isSome(answer) } as AskEvent<Q>)
    return true
  }
  const unanswered = (r: R) => {
    for (const ask of r.asks.keys()) settle(r, ask, Option.none())
  }
  const leave = (r: R, q: Queue.Queue<Out, Cause.Done>) => {
    const answers = r.subs.get(q)
    if (answers === undefined) return
    r.subs.delete(q)
    Queue.endUnsafe(q)
    if (answers) r.answerers--
  }
  const evict = (r: R, q: Queue.Queue<Out, Cause.Done>) => {
    const answers = r.subs.get(q)
    if (answers === undefined) return
    r.subs.delete(q)
    Queue.shutdownUnsafe(q)
    if (answers) r.answerers--
  }
  const subscribe = (r: R, { answers = false }: Subscribing, first?: Out) => {
    const q = Effect.runSync(Queue.bounded<Out, Cause.Done>(queueCapacity))
    r.subs.set(q, answers)
    if (answers) r.answerers++
    if (first) Queue.offerUnsafe(q, first)
    const detach = () => leave(r, q)
    return { events: Stream.fromQueue(q).pipe(Stream.ensuring(Effect.sync(detach))), detach }
  }
  const ask = (r: R, question: Q): Effect.Effect<Option.Option<A>> =>
    Effect.suspend(() => {
      if (r.over || r.answerers === 0) return Effect.succeedNone
      const id = String(++asked)
      const answer = Deferred.makeUnsafe<Option.Option<A>>()
      r.asks.set(id, { question, answer, started: performance.now() })
      const event = { kind: "ask", runId: r.id, ask: id, question } as AskEvent<Q>
      let deliveredToAnswerer = 0
      for (const [q, answers] of r.subs) {
        if (Queue.offerUnsafe(q, event)) {
          if (answers) deliveredToAnswerer++
        } else {
          evict(r, q)
        }
      }
      // If the ask itself could not be delivered to any answering subscriber (e.g. the sole answerer was evicted
      // right on this broadcast), fail closed immediately instead of stranding the run waiting for an unheard ask.
      if (deliveredToAnswerer === 0) {
        r.asks.delete(id)
        return Effect.succeedNone
      }
      return Deferred.await(answer).pipe(Effect.ensuring(Effect.sync(() => void settle(r, id, Option.none()))))
    })
  /** The run over: no longer the conversation's, its questions answered none, every subscriber's stream ended. Once. */
  const end = (r: R, ended: RunEnd) => {
    if (r.over) return
    const how = r.ending ?? ended
    unanswered(r)
    r.over = true
    if (run === r) run = undefined
    for (const q of r.subs.keys()) Queue.endUnsafe(q)
    r.subs.clear()
    r.answerers = 0
    adapter.ended?.(r.command, how, r.snapshot)
    settled()
  }
  /** Read at the stop, the write's own step: a run that has written anything halts, one that has not is withdrawn.
   *  Either way no question of it waits on. */
  const halt = (r: R): "withdrawn" | "halted" => {
    const halts = r.written()
    if (!halts) r.ending = "withdrawn"
    r.stop()
    unanswered(r)
    if (halts) return "halted"
    Effect.runFork(FiberHandle.clear(handle))
    end(r, "withdrawn")
    return "withdrawn"
  }
  const named = (runId: RunId | undefined): R => {
    if (!run || (runId !== undefined && run.id !== runId)) throw new RunOver()
    return run
  }
  return {
    /** The run in flight: its id and snapshot. */
    get current(): { readonly id: RunId; readonly snapshot: Snap } | undefined {
      return run && { id: run.id, snapshot: run.snapshot }
    },
    get pendingFailure(): boolean {
      return failed !== undefined
    },
    /** A run or an unheard failure only this gate holds: the conversation stays open. */
    get pinned(): boolean {
      return run !== undefined || failed !== undefined
    },
    /** A run of `command`, now: its events, the run's id first. Claimed in the same synchronous step, so a check the
     *  caller made just before (a revision) still holds. Clears an unheard failure. */
    begin: (command: Cmd, subscribing: Subscribing = {}): Stream.Stream<Out> => {
      if (run) throw new Busy()
      failed = undefined
      const id = RunId.make(crypto.randomUUID())
      const control = makeRunSignal<Q, A>((question) => ask(r, question))
      const r: R = {
        id,
        command,
        snapshot: adapter.initial(command),
        written: adapter.written(command),
        stop: control.stop,
        send: control.send,
        subs: new Map(),
        waitMs: 0,
        answerers: 0,
        interactive: Boolean(subscribing.answers),
        asks: new Map(),
        over: false,
      }
      run = r
      const events = subscribe(r, subscribing, { kind: "run", runId: id }).events
      FiberHandle.setUnsafe(
        handle,
        Effect.runFork(
          Stream.runForEach(
            adapter.run(
              command,
              adapter.signal(
                { ...control.signal, waitMs: () => r.waitMs, interactive: () => r.interactive },
                () => r.ending === "aborted",
              ),
            ),
            (e) =>
              Effect.sync(() => {
                if (r.over) return
                r.snapshot = adapter.reduce(r.snapshot, e)
                broadcast(r, e)
              }),
          ).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                const stopped = control.signal.stopped()
                if (Exit.isSuccess(exit)) return end(r, stopped ? "halted" : "done")
                if (Cause.hasInterruptsOnly(exit.cause)) return end(r, stopped ? "halted" : "aborted")
                if (r.over || r.ending) return end(r, "aborted")
                const fault = adapter.fault(r.snapshot, Date.now(), exit.cause)
                if (broadcast(r, fault) === 0) failed = { snapshot: r.snapshot, fault } // the next attach hears it
                end(r, "failed")
              }),
            ),
            Effect.ignoreCause,
          ),
        ),
      )
      return events
    },
    /** "withdrawn" before the run has written anything (nothing is saved, the conversation is free at once), "halted"
     *  after (the run ends on the same streams, holding the conversation until it does), null when nothing runs or the
     *  run named is not the one in flight. Unnamed, it stops whatever runs now. */
    stop: (runId?: RunId): "withdrawn" | "halted" | null => {
      const r = run
      if (!r || (runId !== undefined && r.id !== runId)) return null
      return halt(r)
    },
    /** A cut at `address` on the run named (unnamed: the one in flight); false when nothing listens there now. Throws
     *  `RunOver` when that run is not in flight. */
    send: (address: string, runId?: RunId): boolean => named(runId).send(address),
    /** `answer` to the open question `ask` of the run named (unnamed: the one in flight); false when that question
     *  is closed already. Throws `RunOver` when that run is not in flight. */
    answer: (ask: string, answer: A, runId?: RunId): boolean => settle(named(runId), ask, Option.some(answer)),
    /** The live events of the run named (unnamed: the one in flight), from now. Throws `RunOver` when it is not. */
    follow: (runId?: RunId, subscribing: Subscribing = {}): Stream.Stream<Out> =>
      subscribe(named(runId), subscribing).events,
    /** The snapshot and the open questions, then live events, while a run is in flight; a failure nobody heard, once;
     *  none when idle. */
    attach: (subscribing: Subscribing = {}): Attached<Snap, Out, Q> | undefined => {
      const r = run
      if (r)
        return {
          runId: r.id,
          snapshot: r.snapshot,
          asks: [...r.asks].map(([ask, { question }]) => ({ ask, question })),
          ...subscribe(r, subscribing),
        }
      const f = failed
      if (!f) return undefined
      failed = undefined
      settled()
      return { runId: null, snapshot: f.snapshot, asks: [], detach: () => {}, events: Stream.make(f.fault) }
    },
    /** Ends any run in flight at once, unwritten as far as it got, when the conversation is being removed. */
    abort: (): void => {
      failed = undefined
      const r = run
      if (!r) return
      r.ending = "aborted"
      r.stop()
      Effect.runFork(FiberHandle.clear(handle))
      end(r, "aborted")
    },
    /** Ends any run in flight and awaits its fiber. */
    close: Effect.suspend(() => {
      failed = undefined
      const r = run
      if (r) {
        r.ending = "aborted"
        r.stop()
        end(r, "aborted")
      }
      return Scope.close(scope, Exit.void)
    }),
  }
}
export type RunGate<Cmd, Ev, Snap, Fault, Q = never, A = never> = ReturnType<
  typeof makeRunGate<Cmd, Ev, Snap, Fault, unknown, Q, A>
>
