import type { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { readInput } from "./request-input.ts"
import { InvalidRequest } from "./errors.ts"
// The turn in flight on one story, owned by the story (library.ts keeps one beside each session), never by a response.
// `start` runs an action to its end whether anyone listens or not and answers its events as a stream; a response is
// only a subscriber, and closing it stops nothing. `stop` is the player's: before the first character of prose the
// action is interrupted and leaves nothing ("withdrawn"), after it the prose halts where it is and record finishes a
// `stopped` node ("halted", session.ts); "before or after the first character" is this module's state. `busy` is the
// phase running, or null; a story runs one turn at a time (the wire answers a second action 409). `attach` is the
// late subscriber's: the snapshot (the phase, and the draft: the parent it hangs under, the player's input, the prose
// so far, the first draft a rewrite displaced; a `demand` has none, it only amends its node) then the live events,
// no replay. A turn that fails with nobody subscribed keeps its failure for the next `attach`, which consumes it
// (snapshot, then the `error`); a new action clears it. The action's stream passes through `observe` (the server's
// logbook, a reader only: the session's store files the calls with their nodes), whoever listens. The broadcast is
// one Queue per subscriber, private to the run.
import type { Draft } from "@effect-tavern/runtime/src/projection.ts"
export type { Draft } from "@effect-tavern/runtime/src/projection.ts"
import { textOf } from "@effect-tavern/runtime/src/journal.ts"
import {
  decodeAction,
  perform,
  type Action,
  type Event,
  type Events,
  type Phase,
  type Session,
} from "@effect-tavern/runtime/src/session.ts"
import { Cause, Deferred, Effect, Fiber, Queue, Stream } from "effect"

/** What a subscriber reads: the session's events, and the failure as a last element (the wire's `error` event). */
export type Out = Event | { kind: "error"; phase: Phase; at: number; cause: Cause.Cause<unknown> }
export type { Call } from "@effect-tavern/runtime/src/session.ts"

/** The phase an action is in before its first `stage`; a synchronous action (greet, checkout, setField) writes its node
 *  at once, the record's work. */
const first: Partial<Record<Action["kind"], Phase>> = {
  act: "lookup",
  swipe: "lookup",
  reword: "narrate",
  edit: "check",
}
/** The draft an action puts up, as the client draws it (client turn.ts): none for the ones that narrate nothing. */
const draftInput = (s: Session, a: Action): Draft | null => {
  if (a.kind === "act")
    return { parent: a.parent === undefined ? s.log.head : a.parent, input: a.input, text: "", fresh: true }
  if (a.kind !== "swipe" && a.kind !== "reword" && a.kind !== "edit") return null
  const n = s.log.nodes.get(a.node)
  if (!n) return null // the action fails on its own
  if (a.kind === "swipe") return { parent: n.parent, input: n.input, text: "" }
  if (a.kind === "reword") {
    const note = [n.input.note, a.note].filter(Boolean).join("\n") // joined as the session joins it
    return { parent: n.parent, input: note ? { ...n.input, note } : n.input, text: "" }
  }
  return { parent: n.parent, input: a.input ?? n.input, text: a.text ?? textOf(n.reply) }
}

const draftOf = (s: Session, a: Action): Draft | null => {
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
  phase: Phase
  node?: NodeId
  draft: Draft | null
  narrating: boolean // a character of prose has streamed: a stop halts, no longer withdraws
  halt: Deferred.Deferred<void>
  fiber?: Fiber.Fiber<void>
  subs: Set<Queue.Queue<Out, Cause.Done>>
}

import { Busy } from "./errors.ts"
export { Busy } from "./errors.ts"

export const makeTurn = (
  s: Session,
  observe: (action: Action, events: Events) => Events,
  settled: () => void = () => {}, // the story may be idle now: its run ended, or its unheard failure was heard
) => {
  let run: Run | undefined
  let failed: { phase: Phase; draft: Draft | null; at: number; cause: Cause.Cause<unknown> } | undefined
  const subscribe = (r: Run): Stream.Stream<Out> => {
    const q = Effect.runSync(Queue.unbounded<Out, Cause.Done>())
    r.subs.add(q)
    return Stream.fromQueue(q).pipe(Stream.ensuring(Effect.sync(() => void r.subs.delete(q))))
  }
  /** The run over: no longer the story's, every subscriber's stream ends. Idempotent. */
  const end = (r: Run) => {
    const mine = run === r
    if (mine) run = undefined
    for (const q of r.subs) Queue.endUnsafe(q)
    if (mine) settled()
  }
  const track = (r: Run, e: Event) => {
    if (e.kind === "change" && e.node) {
      r.draft = null
      r.node = e.node.id
    }
    if (e.kind === "stage") {
      const prev = r.phase
      r.phase = e.phase
      // a narrate after check is a rewrite (first draft kept as `prev`); narrate after narrate is a prefill resume
      if (e.phase === "narrate" && prev === "check" && r.draft?.text) {
        r.draft = { ...r.draft, text: "", prev: r.draft.text }
      }
    }
    if (e.kind === "delta" && e.part.type === "text-delta") {
      r.narrating = true // reasoning is not prose: the client counts the same
      if (r.draft) r.draft = { ...r.draft, text: r.draft.text + e.part.text }
    }
  }
  const skip = (node: NodeId): Event => {
    const r = run
    if (!r || r.node !== node || (r.phase !== "record" && s.log.nodes.get(node)?.passageStatus !== "pending"))
      throw new InvalidRequest({ message: "this settlement is not the active record attempt" })
    const change = s.skipRecord(node, (c) => {
      for (const q of r.subs) Queue.offerUnsafe(q, { kind: "change", ...c })
    })
    return { kind: "change", ...change }
  }
  return {
    /** The phase of the turn in flight, or null. */
    get busy(): Phase | null {
      return run?.phase ?? null
    },
    get pendingFailure(): boolean {
      return failed !== undefined
    },
    /** Decodes and submits an action; a busy turn accepts only its pending record skip. */
    start: (raw: unknown): Stream.Stream<Out> => {
      const a = readInput(decodeAction, raw, "Invalid turn action")
      if (run) {
        if (a.kind === "skipRecord") return Stream.make(skip(a.node))
        throw new Busy()
      }
      failed = undefined
      const r: Run = {
        phase: first[a.kind] ?? "record",
        ...(a.kind === "retryRecord" ? { node: a.node } : {}),
        draft: draftOf(s, a),
        narrating: false,
        halt: Effect.runSync(Deferred.make<void>()),
        subs: new Set(),
      }
      run = r
      const events = subscribe(r)
      r.fiber = Effect.runFork(
        Stream.runForEach(observe(a, perform(s, a, Deferred.await(r.halt))), (e) =>
          Effect.sync(() => {
            track(r, e)
            for (const q of r.subs) Queue.offerUnsafe(q, e)
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              if (Cause.hasInterruptsOnly(cause)) return
              const at = Date.now()
              if (r.subs.size)
                for (const q of r.subs) Queue.offerUnsafe(q, { kind: "error", phase: r.phase, at, cause })
              else failed = { phase: r.phase, at, draft: r.draft, cause } // nobody heard it: the next attach does
            }),
          ),
          Effect.ensuring(Effect.sync(() => end(r))),
        ),
      )
      return events
    },
    skip,
    drop: (node: NodeId) => {
      if (run) throw new Busy()
      if (!s.log.nodes.has(node)) throw new InvalidRequest({ message: `no node ${node}` })
      return s.drop(node)
    },
    /** "withdrawn" before the first character (nothing is saved, the story is free at once), "halted" after it (the
     *  turn goes on into a `stopped` node, on the same streams), null when nothing runs. */
    stop: (): "withdrawn" | "halted" | null => {
      const r = run
      if (!r) return null
      if (r.phase === "record" && r.node !== undefined && s.cancelRecord(r.node)) {
        return "halted" // the saved node remains; finalization broadcasts failed before closing
      }
      if (r.narrating) {
        Deferred.doneUnsafe(r.halt, Effect.void)
        return "halted"
      }
      if (r.fiber) Effect.runFork(Fiber.interrupt(r.fiber))
      end(r)
      return "withdrawn"
    },
    /** Interrupts any turn in flight at once without saving a node, when the story or its card is being removed. */
    abort: () => {
      failed = undefined
      const r = run
      if (!r) return
      if (r.fiber) Effect.runFork(Fiber.interrupt(r.fiber))
      end(r)
    },
    /** The snapshot and the live events while a turn runs; a failure nobody heard, once; none when idle. */
    attach: (): { phase: Phase | null; draft: Draft | null; events: Stream.Stream<Out> } | undefined => {
      if (run) return { phase: run.phase, draft: run.draft, events: subscribe(run) }
      const f = failed
      if (!f) return undefined
      failed = undefined
      settled()
      return {
        phase: null,
        draft: f.draft,
        events: Stream.make({ kind: "error", phase: f.phase, at: f.at, cause: f.cause }),
      }
    },
  }
}
export type Turn = ReturnType<typeof makeTurn>
