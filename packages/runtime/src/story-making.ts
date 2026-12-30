// What a story's media companions are making (pipeline/stages/media.ts), any number at once, beside its turn (story-turn.ts
// holds one of these). Each job stands on its own node, so a later turn, a Stop or a dream leaves it running. It ends
// early when the player cancels it, sets out to replace the node's prose, drops the node, closes offstage work there (a
// job begun on its own), or the story closes.
import { Cause, Effect, FiberMap, Queue, Scope, Stream } from "effect"
import type { NodeId } from "./ids.ts"
import type { Making } from "./library.ts"
import { Busy, SUBSCRIBER_QUEUE_CAPACITY } from "./run-gate.ts"
import type { Events, Session, SessionCommand } from "./session.ts"
import type { ObservedAction, Out } from "./story-turn.ts"

/** A background command's caller (the player's dream, or their ask for media): its events, a failure last; closing it
 *  stops nothing. */
export const listener = () => {
  const q = Effect.runSync(Queue.bounded<Out, Cause.Done>(SUBSCRIBER_QUEUE_CAPACITY))
  return {
    offer: (e: Out) => {
      if (!Queue.offerUnsafe(q, e)) Queue.shutdownUnsafe(q)
    },
    end: () => {
      Queue.endUnsafe(q)
    },
    events: Stream.fromQueue(q),
  }
}
export type Listener = Pick<ReturnType<typeof listener>, "offer" | "end">

interface Job {
  readonly about: Omit<Making, "label">
  readonly asked: boolean
  label?: string
}
const keyOf = ({ node, agent, item = "" }: Job["about"]) => `${node}/${agent}/${item}`

export const mediaMaking = (
  s: Session,
  observe: (action: ObservedAction, events: Events) => Events,
  settled: () => void,
  scope: Scope.Scope,
) => {
  const fibers = Effect.runSync(FiberMap.make<string, void, never>().pipe(Scope.provide(scope)))
  const jobs = new Map<string, Job>()
  let closed = false

  const make = (about: Job["about"], asked?: Listener) => {
    if (closed) return asked?.end()
    const key = keyOf(about)
    const job: Job = { about, asked: !!asked }
    const events = s.prepareMedia(about.node, about.agent, {
      asked: !!asked,
      item: about.item,
      active: () => jobs.get(key) === job,
      onProgress: (label) => {
        job.label = label
      },
    })
    if (!events) return asked?.end()
    jobs.set(key, job)
    FiberMap.setUnsafe(
      fibers,
      key,
      Effect.runFork(
        Stream.runForEach(observe({ kind: "media", ...about }, events), (event) =>
          Effect.sync(() => asked?.offer(event)),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              if (!Cause.hasInterruptsOnly(cause))
                asked?.offer({ kind: "error", phase: "direct", at: Date.now(), cause })
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              asked?.end()
              if (jobs.get(key) !== job) return
              jobs.delete(key)
              settled()
            }),
          ),
        ),
      ),
    )
  }

  return {
    get running(): boolean {
      return jobs.size > 0
    },
    /** What is being made, as a story's listing says it. */
    get list(): readonly Making[] {
      return [...jobs.values()].map(({ about, label }) => ({ ...about, ...(label !== undefined && { label }) }))
    },
    /** Every companion's own run on a landed node, where it has what it needs. */
    begin: (node: NodeId) => {
      for (const agent of s.mediaAgents()) make({ node, agent })
    },
    /** The player's ask: its caller hears every companion it is for. Busy only with the same ask. */
    ask: ({ node, agent, item }: Extract<SessionCommand, { kind: "media" }>): Stream.Stream<Out> => {
      const asks = s
        .mediaAsked(node, agent, item)
        .map((id) => ({ node, agent: id, ...(item !== undefined && { item }) }))
      if (asks.some((about) => jobs.has(keyOf(about)))) throw new Busy()
      const heard = listener()
      let left = asks.length
      const part: Listener = {
        offer: heard.offer,
        end: () => {
          if (!--left) heard.end()
        },
      }
      for (const about of asks) make(about, part)
      return heard.events
    },
    /** Ends the jobs `which` holds of, unwritten; whether there were any. */
    cancel: (which: (about: Job["about"], asked: boolean) => boolean = () => true): boolean => {
      const ended = [...jobs].filter(([, job]) => which(job.about, job.asked))
      for (const [key] of ended) {
        jobs.delete(key)
        Effect.runFork(FiberMap.remove(fibers, key))
      }
      return ended.length > 0
    },
    /** No job begins or writes from here on; the scope's close ends the fibers. */
    close: () => {
      closed = true
      jobs.clear()
    },
    idle: FiberMap.awaitEmpty(fibers),
  }
}
