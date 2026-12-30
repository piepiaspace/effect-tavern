import type { NodeId, RunId } from "./ids.ts"
// The turn in flight on one story: the story's run gate (run-gate.ts) with an RP turn as its run, and the background
// work a story does after a turn (motifs, a dream, its companions' media) beside it. Owned by the story (its host keeps one beside each session:
// the server's library.ts, the SDK's story session), never by a response.
// A turn is `session.perform` under the gate: it hears the player through one signal (runtime pipeline/signal.ts). A
// turn writes its node, pending, before any model is asked, so a stop before that withdraws it and a stop after halts it:
// the run, still holding the story until its fiber ends, writes the node's prose `stopped` (what narrate wrote, or
// none), cuts any later stage, and runs nothing after it (session.ts); the node's status is the run's to write, never
// `stop`'s. A `skipStage` sent while a run is in flight is a cut at that stage's address on the run's signal: it cuts that
// stage alone and the run writes it `skipped`. `busy` is the phase running, or null. The snapshot a late subscriber reads
// is the phase, the node once the run is on one, and the draft: its parent, input and prose so far. The action's stream
// passes through `observe` (the server's logbook, a reader only: the session's store files the calls with their nodes),
// whoever listens.
import type { Activity } from "./library.ts"
import type { Draft } from "./projection.ts"
import { laid, prose } from "./journal.ts"
import { Rejected } from "./rejected.ts"
import { checkRevision } from "./revision.ts"
import { commandAt, decodeCommand } from "./session-command.ts"
import { type Change, type SessionCommand, type Event, type Events, type Phase, type Session } from "./session.ts"
import { skipAddress, turnSignal } from "./pipeline/signal.ts"
import { Busy, type GateOut, makeRunGate, RunOver } from "./run-gate.ts"
import { type FailedMaking, type Listener, listener, mediaMaking } from "./story-making.ts"
import { Cause, Effect, Exit, FiberHandle, Scope, Stream } from "effect"

/** A turn's failure as its subscribers read it: the phase it failed in. */
export type Fault = { kind: "error"; phase: Phase; at: number; cause: Cause.Cause<unknown> }
/** What a subscriber reads: the run's id first (its starter's), the session's events, and the failure last (`error`). */
export type Out = GateOut<Event, Fault>

/** A change as a reader of the story reads it (projection.ts `TimelineEvent`): the node landed and those a moved head
 *  drew anew, as timeline nodes. */
export const timelineChange = (s: Session, { invalidated, node, nodes: _nodes, ...change }: Change) => ({
  ...change,
  ...s.projectTimelineChange(node, invalidated),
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
  return { parent: n.parent, input: a.input ?? n.input, text: a.text ?? prose(n) }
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

/** What a late subscriber draws while a turn runs; `next`, the log's next id when the run began, is the turn's own. */
interface Standing {
  readonly phase: Phase
  readonly node?: NodeId
  readonly draft: Draft | null
  readonly next: NodeId
}
/** The action is about a node already there (a stage run on it): a stop halts it through the signal, never withdraws. */
const about = (a: SessionCommand) => a.kind === "runStage" || a.kind === "skipStage"

/** Pure: the standing after one of the turn's events. */
const reduce = (r: Standing, e: Event): Standing => {
  switch (e.kind) {
    case "change":
      if (!e.node) return r
      // a node written pending is the draft's own: its prose streams into the draft until it lands. A move with no line
      // put up none, so its node opens it.
      return {
        ...r,
        node: e.node.id,
        draft:
          e.node.turn.proseStatus === "pending"
            ? (r.draft ?? { parent: e.node.parent, input: e.node.turn.input, text: "" })
            : null,
      }
    case "stage":
      // A new passage opens under its own parent. Keep an advance's original draft with its resolved invocations.
      if (e.draft)
        return { ...r, phase: e.phase, draft: r.draft ?? { parent: e.draft.parent, input: e.draft.input, text: "" } }
      return { ...r, phase: e.phase, draft: e.phase === "polish" || e.phase === "record" ? null : r.draft }
    case "delta":
      return e.part.type === "text-delta" && r.draft
        ? { ...r, draft: { ...r.draft, text: r.draft.text + e.part.text } }
        : r
    default:
      return r
  }
}

/** Work on a landed node that goes on with no turn in flight. */
interface Background {
  readonly node: NodeId
}

export type ObservedAction = SessionCommand | { readonly kind: "motifs" | "dream"; readonly node: NodeId }
export const makeTurn = (
  s: Session,
  observe: (action: ObservedAction, events: Events) => Events,
  settled: () => void = () => {}, // the story may be idle now: its run ended, or its unheard failure was heard
  checkDreamModel: () => void = () => {},
) => {
  const scope = Effect.runSync(Scope.make())
  const prepareHandle = Effect.runSync(FiberHandle.make<void, never>().pipe(Scope.provide(scope)))
  const keepHandle = Effect.runSync(FiberHandle.make<void, never>().pipe(Scope.provide(scope)))
  const making = mediaMaking(s, observe, settled, scope)
  let closed = false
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
  // The branch's notes, kept in the background one dream at a time (runtime pipeline/stages/dreamer.ts). A dream stands
  // on its node alone: a later turn or a Stop leaves it running, and it ends early only when that node is dropped, the
  // story closes, or a policy closes it there. If a new turn finishes while one runs, its node is remembered (latest
  // wins) and checked once the dream finishes. The player's dream (the command, `asked`) runs slice after slice up to
  // its node, its caller hearing each.
  let keeping: Background | undefined
  let pendingKeep: NodeId | undefined
  const keep = (node: NodeId, asked?: Listener) => {
    if (closed) return asked?.end()
    if (keeping) {
      if (!asked) pendingKeep = node
      return asked?.end()
    }
    const events = asked ? s.perform({ kind: "dream", node }) : s.prepareDream(node)
    if (!events) return
    let advanced = false
    const job: Background = { node }
    keeping = job
    FiberHandle.setUnsafe(
      keepHandle,
      Effect.runFork(
        Stream.runForEach(observe({ kind: "dream", node }, events), (event) =>
          Effect.sync(() => {
            if (event.kind === "change" && event.node?.turn.dreamt && event.node.id !== node) advanced = true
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
                const next = pendingKeep ?? (advanced ? node : undefined)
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
  const gate = makeRunGate(
    {
      signal: turnSignal,
      run: (a: SessionCommand, signal) => {
        const events = observe(a, s.perform(a, signal))
        if (a.kind !== "swipe" && a.kind !== "reword" && a.kind !== "edit") return events
        // the version that takes the node's place is written: only now is the media being made for the old one given up
        let replaced = false
        return events.pipe(
          Stream.tap((e) =>
            Effect.sync(() => {
              if (replaced || e.kind !== "change" || !e.node) return
              replaced = true
              if (making.cancel(({ node }) => node === a.node)) settled()
            }),
          ),
        )
      },
      initial: (a): Standing => ({
        phase: first(a),
        ...((a.kind === "runStage" || a.kind === "skipStage") && { node: a.node }),
        draft: draftOf(s, a),
        next: s.log.next,
      }),
      reduce,
      // the session commits on this thread, so its log says at once whether the run's node is written, ahead of the
      // run's events reaching `reduce`
      written: (a) => {
        const next = s.log.next
        return () => about(a) || s.log.next !== next
      },
      fault: (r, at, cause): Fault => ({ kind: "error", phase: r.phase, at, cause }),
      ended: (a, how, r) => {
        // what the run dropped takes the work kept on it along
        if (pendingKeep !== undefined && !s.log.nodes.has(pendingKeep)) pendingKeep = undefined
        if (keeping && !s.log.nodes.has(keeping.node)) cancelKeep()
        making.cancel(({ node }) => !s.log.nodes.has(node))
        making.follow()
        if (how !== "done" || r.node === undefined) return
        // A passage may be the last node the run landed. Use that node even when the action named its parent.
        const landed = r.node >= r.next && (a.kind !== "greet" || !!s.log.nodes.get(r.next)?.input.note)
        if (!landed && !(a.kind === "runStage" && (a.stage === "record" || a.stage === "narrate"))) return
        prepare(r.node)
        keep(r.node)
        // a run may land more than one turn (a passage opens after it), each with a scene of its own to picture
        const scenes = [...s.log.nodes.values()].filter((t) => (t.id >= r.next || t.id === r.node) && !laid(t))
        for (const t of scenes) making.begin(t.id)
      },
    },
    settled,
  )
  /** A skip of a stage of the run in flight: a cut at that stage's address (the run writes it, on its own streams);
   *  this response answers that write, or ends with the run when the stage was over before the skip reached it. */
  const skip = (
    node: NodeId,
    stage: Extract<SessionCommand, { kind: "skipStage" }>["stage"],
    runId: RunId | undefined,
  ): Stream.Stream<Out> => {
    if (runId !== undefined && gate.current?.id !== runId) throw new RunOver()
    if (!s.log.nodes.has(node)) throw new Rejected({ message: `no node ${node}` })
    if (!gate.send(skipAddress(node, stage), runId)) throw new Busy()
    return gate.follow(runId).pipe(
      Stream.filter(
        (e) => e.kind === "change" && e.node?.id === node && e.node.turn.stages?.[stage]?.status === "skipped",
      ),
      Stream.take(1),
    )
  }
  return {
    /** The phase of the turn in flight, or null. */
    get busy(): Phase | null {
      return gate.current?.snapshot.phase ?? null
    },
    get pendingFailure(): boolean {
      return gate.pendingFailure
    },
    get preparing(): NodeId | undefined {
      return preparing?.node
    },
    get activity(): Activity {
      return {
        busy: gate.current?.snapshot.phase ?? null,
        ...(preparing && { preparing: preparing.node }),
        ...(keeping && { keeping: keeping.node }),
        ...(making.running && { making: making.list }),
        contentRevision: s.contentRevision(),
      }
    },
    /** The companions' runs that failed, for its host to word. */
    get failedMedia(): readonly FailedMaking[] {
      return making.failures
    },
    /** Work or an unheard failure only this object holds: the session stays open. */
    get pinned(): boolean {
      return gate.pinned || !!preparing || !!keeping || making.running
    },
    /** The story's one door: a command as any caller sends it, decoded here once, its revision checked, its node
     *  resolved (a node it leaves out is the head, session-command.ts `commandAt`; a skip's, the node of the run in
     *  flight), then run. An action that names a revision the story has moved past is refused `StaleRevision` before
     *  anything else, the check and the claim of the story one synchronous step, so no write lands between them. A busy
     *  turn accepts only a skip of one of its stages; a skip that names a run other than the one in flight (it ended, or
     *  never was) does nothing and is refused `RunOver` (a 204 on the wire). The player's dream runs in the background,
     *  beside the turns that follow, and is busy while a turn or other keeping holds the story. Their ask for a turn's
     *  media is taken while a turn runs too, and is busy only where the same items are being made; so is taking one off. */
    start: (raw: unknown): Stream.Stream<Out> => {
      const wire = decodeCommand(raw)
      checkRevision(s.revision(), wire.expectedRevision)
      const live = gate.current
      const { expectedRevision: _, ...command } = commandAt(
        wire,
        wire.kind === "skipStage" && live?.snapshot.node !== undefined ? live.snapshot.node : s.log.head,
      )
      const a: SessionCommand = command
      if (a.kind === "media") {
        if (!s.log.nodes.has(a.node)) throw new Rejected({ message: `no node ${a.node}` })
        return making.ask(a)
      }
      if (a.kind === "removeMedia") return making.remove(a)
      if (a.kind === "skipStage" && a.runId !== undefined) return skip(a.node, a.stage, a.runId)
      if (live) {
        if (a.kind === "skipStage") return skip(a.node, a.stage, undefined)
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
      return gate.begin(a)
    },
    /** The story's or its card's stage policy changed, or the roles mounted on either: background work the plan at its
     *  node no longer opens, or whose role is off, ends now, unwritten. Motifs are an offstage call, and so is media
     *  nobody asked for; a dream is `dream`, closed too with offstage. A remembered node is still checked, for what it may still need. */
    policyChanged: (): void => {
      const motifs = !!preparing && !s.planAt(preparing.node).offstage && cancelPreparation()
      const plan = keeping && s.planAt(keeping.node)
      const kept = !!plan && plan.dream === "off"
      if (kept) {
        keeping = undefined
        Effect.runFork(FiberHandle.clear(keepHandle))
        const next = pendingKeep
        pendingKeep = undefined
        if (next !== undefined && s.log.nodes.has(next)) keep(next)
      }
      const made = making.cancel(
        ({ node, agent }, asked) => !asked && (!s.mediaMounted().includes(agent) || !s.planAt(node).offstage),
      )
      if (motifs || kept || made) settled()
    },
    /** "withdrawn" before the run's node is written (nothing is saved, the story is free at once: the write reads the
     *  Stop in the same step), "halted" after it (the run ends on the same streams, holding the story until it does:
     *  the node's prose is written `stopped` with what narrate wrote, a later stage is cut, nothing after it runs), null
     *  when nothing runs. Naming a run (`runId`) stops that run or nothing (null); unnamed, it stops whatever runs
     *  now, and with no run the background preparation. */
    stop: (runId?: RunId): "withdrawn" | "halted" | null => {
      if (gate.current) return gate.stop(runId)
      if (runId !== undefined || !cancelPreparation()) return null
      settled()
      return "halted"
    },
    /** Ends the media being made for a node: one companion's (`agent`), one item's, or all of it. What stood stands. */
    cancelMedia: (node: NodeId, agent?: string, item?: string): boolean => {
      const any = making.cancel(
        (job) =>
          job.node === node &&
          (agent === undefined || job.agent === agent) &&
          (item === undefined || job.item === item),
      )
      if (any) settled()
      return any
    },
    /** Interrupts any turn in flight at once without saving a node, when the story or its card is being removed. */
    abort: () => {
      cancelPreparation()
      cancelKeep()
      making.cancel()
      gate.abort()
    },
    /** Interrupts every turn and background fiber in flight and awaits their finalizers. */
    close: Effect.suspend(() => {
      closed = true
      preparing = undefined
      keeping = undefined
      pendingKeep = undefined
      making.close()
      return Effect.andThen(gate.close, Scope.close(scope, Exit.void))
    }),
    /** Awaits what runs in the background (motifs, a dream, media) to complete naturally. */
    drain: Effect.whileLoop({
      while: () =>
        !closed && (preparing !== undefined || keeping !== undefined || pendingKeep !== undefined || making.running),
      body: () =>
        Effect.all([FiberHandle.awaitEmpty(prepareHandle), FiberHandle.awaitEmpty(keepHandle), making.idle], {
          concurrency: "unbounded",
          discard: true,
        }),
      step: () => {},
    }),
    /** The snapshot and the live events while a turn runs; a failure nobody heard, once (no run, its draft); none when
     *  idle. */
    attach: ():
      | {
          runId: RunId | null
          phase: Phase | null
          node?: NodeId
          draft: Draft | null
          detach: () => void
          events: Stream.Stream<Out>
        }
      | undefined => {
      const at = gate.attach()
      if (!at) return undefined
      const { phase, node, draft } = at.snapshot
      if (at.runId === null) return { runId: null, phase: null, draft, detach: at.detach, events: at.events }
      return {
        runId: at.runId,
        phase,
        ...(node !== undefined && { node }),
        draft,
        detach: at.detach,
        events: at.events,
      }
    },
  }
}
export type Turn = ReturnType<typeof makeTurn>
