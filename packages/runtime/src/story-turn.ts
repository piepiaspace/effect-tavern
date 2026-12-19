import { type NodeId, RunId } from "./ids.ts"
// The turn in flight on one story, owned by the story (its host keeps one beside each session: the server's library.ts,
// the SDK's story session), never by a response.
// `start` runs an action to its end whether anyone listens or not and answers its events as a stream; a response is
// only a subscriber, and closing it stops nothing. The run hears the player through one signal (runtime
// pipeline/signal.ts). `stop` is the player's and ends the whole run: before the run's node is written (a turn writes
// it, pending, before any model is asked), the action is interrupted and leaves nothing ("withdrawn"); after, the
// signal stops it ("halted") and the run, still holding the story until its fiber ends, writes the node's prose
// `stopped` (what narrate wrote, or none), cuts any later stage, and runs nothing after it (session.ts); which of the
// two is this module's state. The node's status is the run's to write, never `stop`'s. A `skipStage` sent while a run is in flight is the
// signal's too: it cuts that stage alone and the run writes it `skipped`. `busy` is the phase running, or null; a story
// runs one turn at a time (the wire answers a second action 409). Each run has an id of its own (`RunId`, minted here,
// never stored): its starter reads it first on its stream, a late subscriber in its snapshot, and a stop or a skip that
// names it reaches that run or nothing (one that ended, or the next, is left alone; so is the background preparation).
// `attach` is the late subscriber's: the snapshot (the run's id, its phase, and the draft: its parent, input and
// prose so far) then live events. An unheard failure reaches the next attach
// (snapshot, then the `error`); a new action clears it. The action's stream passes through `observe` (the server's
// logbook, a reader only: the session's store files the calls with their nodes), whoever listens. The broadcast is
// one Queue per subscriber, private to the run.
import type { Activity } from "./library.ts"
import type { Draft } from "./projection.ts"
import { textOf } from "./journal.ts"
import { Rejected } from "./rejected.ts"
import { checkRevision } from "./revision.ts"
import { commandAt, decodeCommand } from "./session-command.ts"
import { type Change, type SessionCommand, type Event, type Events, type Phase, type Session } from "./session.ts"
import { makeSignal, type SignalAction } from "./pipeline/signal.ts"
import { Cause, Effect, Exit, FiberHandle, Queue, Schema, Scope, Stream } from "effect"

/** What a subscriber reads: the run's id first (its starter's), the session's events, and the failure last (`error`). */
export type Out =
  | Event
  | { kind: "run"; runId: RunId }
  | { kind: "error"; phase: Phase; at: number; cause: Cause.Cause<unknown> }

/** A change as a reader of the story reads it (projection.ts `TimelineEvent`): the node landed and those a moved head
 *  drew anew, as timeline nodes. */
export const timelineChange = (s: Session, { invalidated, node, nodes: _nodes, ...change }: Change) => ({
  ...change,
  ...(node && { node: s.projectTimeline(node) }),
  ...(invalidated?.length && { updated: invalidated.map((id) => s.timelineNode(id)) }),
})

/** The phase an action is in before its first `stage`; a synchronous action (greet, checkout, setField, an idle
 *  skipStage) writes its node at once, the record's work; declining record may then probe the storybook's cues. A
 *  narrate run again on a node looks its context up again first. */
const first = (a: SessionCommand): Phase =>
  a.kind === "advance" || a.kind === "swipe" || (a.kind === "runStage" && a.stage === "narrate")
    ? "lookup"
    : a.kind === "reword"
      ? "narrate"
      : "record"
/** The draft an action puts up, as the client draws it (client turn.ts): none for the ones that narrate nothing. */
const draftInput = (s: Session, a: SessionCommand): Draft | null => {
  if (a.kind === "advance")
    return a.input
      ? { parent: a.parent === undefined ? s.log.head : a.parent, input: a.input, text: "", fresh: true }
      : null
  const narrates = a.kind === "runStage" && a.stage === "narrate"
  if (a.kind !== "swipe" && a.kind !== "reword" && a.kind !== "edit" && !narrates) return null
  const n = s.log.nodes.get(a.node)
  if (!n) return null // the action fails on its own
  if (a.kind !== "reword" && a.kind !== "edit") return { parent: n.parent, input: n.input, text: "" }
  if (a.kind === "reword") {
    const note = [n.input.note, a.note].filter(Boolean).join("\n") // joined as the session joins it
    return { parent: n.parent, input: note ? { ...n.input, note } : n.input, text: "" }
  }
  return { parent: n.parent, input: a.input ?? n.input, text: a.text ?? textOf(n.reply) }
}

const draftOf = (s: Session, a: SessionCommand): Draft | null => {
  const d = draftInput(s, a)
  if (!d?.input.invoke?.length || (d.parent !== null && !s.log.nodes.has(d.parent))) return d
  const catalog = s.activeContext(d.parent).playerCatalog
  const prior = "node" in a && a.node !== null && s.log.nodes.has(a.node) ? s.timelineNode(a.node).invocations : []
  return {
    ...d,
    invocations: d.input.invoke.flatMap((id) => {
      const item = catalog.find((i) => i.resourceId === id) ?? prior.find((i) => i.resourceId === id)
      return item ? [{ resourceId: item.resourceId, title: item.title, source: item.source }] : []
    }),
  }
}

interface Run {
  id: RunId
  phase: Phase
  node?: NodeId
  draft: Draft | null
  // a stop halts through the signal, never withdraws: the action is about a node already there (a stage run on it)
  halts: boolean
  next: NodeId // the log's next id when the run began: the run's node is written once it moved
  send: (a: SignalAction) => boolean
  subs: Set<Queue.Queue<Out, Cause.Done>>
}
/** A second action while a run holds the story: a story runs one turn at a time. */
export class Busy extends Schema.TaggedError<Busy>()("tavern/Busy", {}) {
  readonly code = "busy" as const
  override get message() {
    return "story is busy: a turn is in flight"
  }
}

/** A skip that names a run no longer in flight (or never was): nothing is done and nothing failed (the wire's 204). */
export class RunOver extends Schema.TaggedError<RunOver>()("tavern/RunOver", {}) {
  override get message() {
    return "the run named is not in flight"
  }
}

/** Work on a landed node that goes on with no turn in flight. */
interface Background {
  readonly node: NodeId
}

/** A background command's caller (the player's dream): its events, a failure last; closing it stops nothing. */
const listener = () => {
  const q = Effect.runSync(Queue.unbounded<Out, Cause.Done>())
  return {
    offer: (e: Out) => void Queue.offerUnsafe(q, e),
    end: () => Queue.endUnsafe(q),
    events: Stream.fromQueue(q),
  }
}
type Listener = ReturnType<typeof listener>

export type ObservedAction = SessionCommand | { readonly kind: "motifs" | "handoff" | "dream"; readonly node: NodeId }
export const makeTurn = (
  s: Session,
  observe: (action: ObservedAction, events: Events) => Events,
  settled: () => void = () => {}, // the story may be idle now: its run ended, or its unheard failure was heard
  checkDreamModel: () => void = () => {},
) => {
  const scope = Effect.runSync(Scope.make())
  const runHandle = Effect.runSync(FiberHandle.make<void>().pipe(Scope.provide(scope)))
  const prepareHandle = Effect.runSync(FiberHandle.make<void, never>().pipe(Scope.provide(scope)))
  const keepHandle = Effect.runSync(FiberHandle.make<void, never>().pipe(Scope.provide(scope)))
  let closed = false
  let run: Run | undefined
  let preparing: Background | undefined
  const cancelPreparation = () => {
    const job = preparing
    preparing = undefined
    if (job) Effect.runFork(FiberHandle.clear(prepareHandle))
    return job !== undefined
  }
  const prepare = (node: NodeId) => {
    if (closed) return
    const job: Background = { node }
    const events = s.prepareMotifs(node, () => preparing === job)
    if (!events) return
    preparing = job
    FiberHandle.setUnsafe(
      prepareHandle,
      Effect.runFork(
        Stream.runDrain(observe({ kind: "motifs", node }, events)).pipe(
          Effect.ignoreCause,
          Effect.ensuring(
            Effect.sync(() => {
              if (preparing !== job) return
              preparing = undefined
              settled()
            }),
          ),
        ),
      ),
    )
  }
  // What slides out of the window, kept in the background one job at a time (runtime pipeline/stages/dreamer.ts): the
  // window's handoff first when it is due, then the branch's notes. A job stands on its node alone: a later turn or a
  // Stop leaves it running, and it ends early only when that node is dropped, the story closes, or a policy closes it
  // there. If a new turn finishes while one runs, its node is remembered (latest wins) and checked once the job
  // finishes; after a handoff its own node is checked again, for the dream it went ahead of. The player's dream (the
  // command, `asked`) runs slice after slice up to its node, its caller hearing each.
  let keeping: (Background & { readonly kind: "handoff" | "dream" }) | undefined
  let pendingKeep: NodeId | undefined
  const keep = (node: NodeId, asked?: Listener) => {
    if (closed) return asked?.end()
    if (keeping) {
      if (!asked) pendingKeep = node
      return asked?.end()
    }
    const handoff = asked ? undefined : s.prepareHandoff(node)
    const kind = handoff ? "handoff" : "dream"
    const events = handoff ?? (asked ? s.perform({ kind: "dream", node }) : s.prepareDream(node))
    if (!events) return
    let advanced = false
    const job = { node, kind } as const
    keeping = job
    FiberHandle.setUnsafe(
      keepHandle,
      Effect.runFork(
        Stream.runForEach(observe({ kind, node }, events), (event) =>
          Effect.sync(() => {
            if (kind === "dream" && event.kind === "change" && event.node?.turn.dreamt && event.node.id !== node)
              advanced = true
            asked?.offer(event)
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              if (!Cause.hasInterruptsOnly(cause))
                asked?.offer({ kind: "error", phase: "direct", at: Date.now(), cause })
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (keeping !== job) return asked?.end()
              keeping = undefined
              if (!closed && advanced && asked && s.log.nodes.has(node)) {
                keep(node, asked)
              } else {
                asked?.end()
                const next = pendingKeep ?? (kind === "handoff" || advanced ? node : undefined)
                pendingKeep = undefined
                if (!closed && next !== undefined && s.log.nodes.has(next)) keep(next)
              }
              settled()
            }),
          ),
        ),
      ),
    )
  }
  const cancelKeep = () => {
    const job = keeping
    keeping = undefined
    pendingKeep = undefined
    if (job) Effect.runFork(FiberHandle.clear(keepHandle))
    return job !== undefined
  }
  let failed: { phase: Phase; draft: Draft | null; at: number; cause: Cause.Cause<unknown> } | undefined
  const subscribe = (r: Run): Stream.Stream<Out> => {
    const q = Effect.runSync(Queue.unbounded<Out, Cause.Done>())
    r.subs.add(q)
    return Stream.fromQueue(q).pipe(
      Stream.ensuring(
        Effect.sync(() => {
          r.subs.delete(q)
          Queue.endUnsafe(q)
        }),
      ),
    )
  }
  /** The run over: no longer the story's, every subscriber's stream ends. Idempotent. */
  const end = (r: Run, prepareAt?: NodeId) => {
    const mine = run === r
    if (mine) run = undefined
    for (const q of r.subs) Queue.endUnsafe(q)
    if (mine) {
      // what the run dropped takes the work kept on it along
      if (pendingKeep !== undefined && !s.log.nodes.has(pendingKeep)) pendingKeep = undefined
      if (keeping && !s.log.nodes.has(keeping.node)) cancelKeep()
      if (prepareAt !== undefined) {
        prepare(prepareAt)
        keep(prepareAt)
      }
      settled()
    }
  }
  const track = (r: Run, e: Event) => {
    if (e.kind === "change" && e.node) {
      r.node = e.node.id
      // a node written pending is the draft's own: its prose streams into the draft until it lands
      if (e.node.turn.proseStatus !== "pending") r.draft = null
    }
    if (e.kind === "stage") {
      r.phase = e.phase
      // A new passage opens under its own parent. Keep an advance's original draft with its resolved invocations.
      if (e.draft) {
        if (!r.draft) r.draft = { parent: e.draft.parent, input: e.draft.input, text: "" }
      } else if (e.phase === "polish" || e.phase === "record") r.draft = null
    }
    if (e.kind === "delta" && e.part.type === "text-delta" && r.draft)
      r.draft = { ...r.draft, text: r.draft.text + e.part.text }
  }
  /** A skip of a stage of the run in flight: the signal's (the run writes it, on its own streams); this response
   *  answers that write, or ends with the run when the stage was over before the skip reached it. */
  const skip = (
    r: Run,
    node: NodeId,
    stage: Extract<SessionCommand, { kind: "skipStage" }>["stage"],
  ): Stream.Stream<Out> => {
    if (!s.log.nodes.has(node)) throw new Rejected({ message: `no node ${node}` })
    if (!r.send({ kind: "skip", node, stage })) throw new Busy()
    return subscribe(r).pipe(
      Stream.filter(
        (e) => e.kind === "change" && e.node?.id === node && e.node.turn.stages?.[stage]?.status === "skipped",
      ),
      Stream.take(1),
    )
  }
  return {
    /** The phase of the turn in flight, or null. */
    get busy(): Phase | null {
      return run?.phase ?? null
    },
    get pendingFailure(): boolean {
      return failed !== undefined
    },
    get preparing(): NodeId | undefined {
      return preparing?.node
    },
    get activity(): Activity {
      return {
        busy: run?.phase ?? null,
        ...(preparing && { preparing: preparing.node }),
        ...(keeping && { keeping: keeping.node }),
      }
    },
    /** Work or an unheard failure only this object holds: the session stays open. */
    get pinned(): boolean {
      return !!run || !!preparing || !!keeping || !!failed
    },
    /** The story's one door: a command as any caller sends it, decoded here once, its revision checked, its node
     *  resolved (a node it leaves out is the head, session-command.ts `commandAt`; a skip's, the node of the run in
     *  flight), then run. An action that names a revision the story has moved past is refused `StaleRevision` before
     *  anything else, the check and the claim of the story one synchronous step, so no write lands between them. A busy
     *  turn accepts only a skip of one of its stages; a skip that names a run other than the one in flight (it ended, or
     *  never was) does nothing and is refused `RunOver` (a 204 on the wire). The player's dream runs in the background,
     *  beside the turns that follow, and is busy while a turn or other keeping holds the story. */
    start: (raw: unknown): Stream.Stream<Out> => {
      const wire = decodeCommand(raw)
      checkRevision(s.revision(), wire.expectedRevision)
      const { expectedRevision: _, ...command } = commandAt(
        wire,
        wire.kind === "skipStage" && run?.node !== undefined ? run.node : s.log.head,
      )
      const a: SessionCommand = command
      if (a.kind === "skipStage" && a.runId !== undefined) {
        if (run?.id !== a.runId) throw new RunOver()
        return skip(run, a.node, a.stage)
      }
      if (run) {
        if (a.kind === "skipStage") return skip(run, a.node, a.stage)
        throw new Busy()
      }
      if (a.kind === "dream") {
        if (keeping) throw new Busy()
        checkDreamModel()
        const heard = listener()
        keep(a.node, heard)
        return heard.events
      }
      cancelPreparation()
      failed = undefined
      const about = a.kind === "runStage" || a.kind === "skipStage"
      const { signal, send } = makeSignal()
      const r: Run = {
        id: RunId.make(crypto.randomUUID()),
        phase: first(a),
        ...(about ? { node: a.node } : {}),
        draft: draftOf(s, a),
        halts: about,
        next: s.log.next,
        send,
        subs: new Set(),
      }
      run = r
      const events = Stream.concat(Stream.succeed<Out>({ kind: "run", runId: r.id }), subscribe(r))
      let prepareAt: NodeId | undefined
      FiberHandle.setUnsafe(
        runHandle,
        Effect.runFork(
          Stream.runForEach(observe(a, s.perform(a, signal)), (e) =>
            Effect.sync(() => {
              track(r, e)
              for (const q of r.subs) if (!Queue.offerUnsafe(q, e)) r.subs.delete(q)
            }),
          ).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (r.node === undefined) return
                // A passage may be the last node the run landed. Use that node even when the action named its parent.
                const landed = r.node >= r.next && (a.kind !== "greet" || !!s.log.nodes.get(r.next)?.input.note)
                if (landed || (a.kind === "runStage" && (a.stage === "record" || a.stage === "narrate")))
                  prepareAt = r.node
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                if (Cause.hasInterruptsOnly(cause)) return
                const at = Date.now()
                const err: Out = { kind: "error", phase: r.phase, at, cause }
                let delivered = 0
                for (const q of r.subs) {
                  if (Queue.offerUnsafe(q, err)) delivered++
                  else r.subs.delete(q)
                }
                if (delivered === 0) failed = { phase: r.phase, at, draft: r.draft, cause } // nobody heard it: the next attach does
              }),
            ),
            Effect.ensuring(Effect.sync(() => end(r, signal.stopped() ? undefined : prepareAt))),
          ),
        ),
      )
      return events
    },
    /** The story's or its card's stage policy changed: background work the plan at its node no longer opens ends now,
     *  unwritten. Motifs and the handoff are offstage calls; a dream is `dream`, closed too with offstage. A handoff
     *  outlives a closed dream alone (the window is cut either way); a remembered node is still checked, for what it
     *  may still need. */
    policyChanged: (): void => {
      const motifs = !!preparing && !s.planAt(preparing.node).offstage && cancelPreparation()
      const plan = keeping && s.planAt(keeping.node)
      const kept = !!plan && !(keeping!.kind === "dream" ? plan.dream : plan.offstage)
      if (kept) {
        keeping = undefined
        Effect.runFork(FiberHandle.clear(keepHandle))
        const next = pendingKeep
        pendingKeep = undefined
        if (next !== undefined && s.log.nodes.has(next)) keep(next)
      }
      if (motifs || kept) settled()
    },
    /** "withdrawn" before the run's node is written (nothing is saved, the story is free at once: the write reads the
     *  Stop in the same step), "halted" after it (the run ends on the same streams, holding the story until it does:
     *  the node's prose is written `stopped` with what narrate wrote, a later stage is cut, nothing after it runs), null
     *  when nothing runs. Naming a run (`runId`) stops that run or nothing (null); unnamed, it stops whatever runs
     *  now, and with no run the background preparation. */
    stop: (runId?: RunId): "withdrawn" | "halted" | null => {
      const r = run
      if (runId !== undefined && r?.id !== runId) return null
      if (!r) {
        if (!cancelPreparation()) return null
        settled()
        return "halted"
      }
      // the session commits on this thread, so its log says at once whether the run's node is written, ahead of the
      // run's events reaching `track`
      if (r.halts || s.log.next !== r.next) {
        r.send({ kind: "stop" })
        return "halted"
      }
      r.send({ kind: "stop" })
      Effect.runFork(FiberHandle.clear(runHandle))
      end(r)
      return "withdrawn"
    },
    /** Interrupts any turn in flight at once without saving a node, when the story or its card is being removed. */
    abort: () => {
      cancelPreparation()
      cancelKeep()
      failed = undefined
      const r = run
      if (!r) return
      r.send({ kind: "stop" })
      Effect.runFork(FiberHandle.clear(runHandle))
      end(r)
    },
    /** Interrupts every turn and background fiber in flight and awaits their finalizers. */
    close: Effect.suspend(() => {
      closed = true
      preparing = undefined
      keeping = undefined
      pendingKeep = undefined
      failed = undefined
      const r = run
      if (r) {
        r.send({ kind: "stop" })
        end(r)
      }
      return Scope.close(scope, Exit.void)
    }),
    /** Awaits background motifs preparation and keeping (handoff, dream) fibers to complete naturally. */
    drain: Effect.whileLoop({
      while: () => !closed && (preparing !== undefined || keeping !== undefined || pendingKeep !== undefined),
      body: () =>
        Effect.all([FiberHandle.awaitEmpty(prepareHandle), FiberHandle.awaitEmpty(keepHandle)], {
          concurrency: "unbounded",
          discard: true,
        }),
      step: () => {},
    }),
    /** The snapshot and the live events while a turn runs; a failure nobody heard, once; none when idle. */
    attach: ():
      | { runId: RunId | null; phase: Phase | null; node?: NodeId; draft: Draft | null; events: Stream.Stream<Out> }
      | undefined => {
      if (run)
        return {
          runId: run.id,
          phase: run.phase,
          ...(run.node !== undefined && { node: run.node }),
          draft: run.draft,
          events: subscribe(run),
        }
      const f = failed
      if (!f) return undefined
      failed = undefined
      settled()
      return {
        runId: null,
        phase: null,
        draft: f.draft,
        events: Stream.make({ kind: "error", phase: f.phase, at: f.at, cause: f.cause }),
      }
    },
  }
}
export type Turn = ReturnType<typeof makeTurn>
