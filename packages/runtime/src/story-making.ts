// What a story's media companions are making (pipeline/stages/media.ts), any number at once, beside its turn (story-turn.ts
// holds one of these). Each job stands on its own node, so a later turn, a Stop or a dream leaves it running. It ends
// early when the player cancels it, replaces the node, drops it, changes what the scene reads as, closes offstage work
// there or takes the role off the story (a job begun on its own), or the story closes.
import { Cause, Effect, FiberMap, Queue, Scope, Stream } from "effect"
import type { NodeId } from "./ids.ts"
import type { Making } from "./library.ts"
import type { MediaMaking } from "./pipeline/stages/media.ts"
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

type About = Omit<Making, "label">
interface Job {
  readonly about: About
  readonly asked: boolean
  readonly stands: MediaMaking["stands"]
  label?: string
}
/** A run that failed, by what it was to make: when it began and when it failed. */
export interface FailedMaking extends About {
  readonly began: number
  readonly at: number
  readonly cause: Cause.Cause<unknown>
}
/** Two jobs that would write the same items: a role's whole work on a turn takes in every one of its items there. */
const conflicts = (a: About, b: About) =>
  a.node === b.node && a.agent === b.agent && (a.item === undefined || b.item === undefined || a.item === b.item)
/** Failures kept for the player to read, the newest. A tool that is down fails every turn. */
const FAILURES = 32

export const mediaMaking = (
  s: Session,
  observe: (action: ObservedAction, events: Events) => Events,
  settled: () => void,
  scope: Scope.Scope,
) => {
  const fibers = Effect.runSync(FiberMap.make<string, void, never>().pipe(Scope.provide(scope)))
  const jobs = new Map<string, Job>()
  let failures: readonly FailedMaking[] = []
  let begun = 0
  let closed = false
  const taken = (about: About) => [...jobs.values()].some((job) => conflicts(job.about, about))

  const make = (about: About, asked?: Listener) => {
    if (closed) return asked?.end()
    const key = String(++begun)
    const began = Date.now()
    let label: string | undefined
    const made = s.prepareMedia(about.node, about.agent, {
      asked: !!asked,
      item: about.item,
      active: () => jobs.has(key),
      onProgress: (next) => {
        label = next
      },
    })
    if (!made) return asked?.end()
    const { events, stands } = made
    jobs.set(key, {
      about,
      asked: !!asked,
      stands,
      get label() {
        return label
      },
    })
    failures = failures.filter((f) => !conflicts(f, about))
    FiberMap.setUnsafe(
      fibers,
      key,
      Effect.runFork(
        Stream.runForEach(observe({ kind: "media", ...about }, events), (event) =>
          Effect.sync(() => asked?.offer(event)),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              if (Cause.hasInterruptsOnly(cause)) return
              const at = Date.now()
              if (jobs.has(key)) failures = [...failures, { ...about, began, at, cause }].slice(-FAILURES)
              asked?.offer({ kind: "error", phase: "direct", at, cause })
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              asked?.end()
              if (jobs.delete(key)) settled()
            }),
          ),
        ),
      ),
    )
  }

  const end = (which: (job: Job) => boolean): readonly Job[] => {
    const ended = [...jobs].filter(([, job]) => which(job))
    for (const [key] of ended) {
      jobs.delete(key)
      Effect.runFork(FiberMap.remove(fibers, key))
    }
    return ended.map(([, job]) => job)
  }
  /** A role's own run on a landed node, where it has what it needs and nothing of it is being made there. */
  const auto = (about: About) => {
    if (!taken(about)) make(about)
  }

  return {
    get running(): boolean {
      return jobs.size > 0
    },
    /** The runs that failed, each until another is begun in its place. */
    get failures(): readonly FailedMaking[] {
      return failures
    },
    /** What is being made, as a story's listing says it. */
    get list(): readonly Making[] {
      return [...jobs.values()].map(({ about, label }) => ({ ...about, ...(label !== undefined && { label }) }))
    },
    /** Every mounted role's own run on a landed node. */
    begin: (node: NodeId) => {
      for (const agent of s.mediaMounted()) auto({ node, agent })
    },
    /** A command is over: what stands on a scene it changed is given up now, its tool with it, and a run the story began
     *  itself is begun again on the scene as it reads. */
    follow: () => {
      failures = failures.filter((f) => s.log.nodes.has(f.node))
      for (const { about, asked } of end((job) => !job.stands())) if (!asked && s.log.nodes.has(about.node)) auto(about)
    },
    /** The player's ask: its caller hears every companion it is for. Busy where the same items are being made. */
    ask: ({ node, agent, item }: Extract<SessionCommand, { kind: "media" }>): Stream.Stream<Out> => {
      const asks = s
        .mediaAsked(node, agent, item)
        .map((id) => ({ node, agent: id, ...(item !== undefined && { item }) }))
      if (asks.some(taken)) throw new Busy()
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
    /** An item taken off its turn, answered as any command is. A job making it again has nothing to land on. */
    remove: (a: Extract<SessionCommand, { kind: "removeMedia" }>): Stream.Stream<Out> => {
      const heard = listener()
      Effect.runFork(
        Stream.runForEach(observe(a, s.perform(a)), (event) => Effect.sync(() => heard.offer(event))).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => heard.offer({ kind: "error", phase: "direct", at: Date.now(), cause })),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              const gone = (about: About) => about.node === a.node && about.item === a.itemId
              const standing = s.log.nodes.get(a.node)?.generatedMedia
              const { illustrations = [], audio = [] } = standing ?? {}
              if (![...illustrations, ...audio].some((m) => m.itemId === a.itemId)) {
                failures = failures.filter((f) => !gone(f))
                if (end((job) => gone(job.about)).length) settled()
              }
              heard.end()
            }),
          ),
        ),
      )
      return heard.events
    },
    /** Ends the jobs `which` holds of, unwritten; whether there were any. */
    cancel: (which: (about: About, asked: boolean) => boolean = () => true): boolean =>
      end((job) => which(job.about, job.asked)).length > 0,
    /** No job begins or writes from here on; the scope's close ends the fibers. */
    close: () => {
      closed = true
      jobs.clear()
    },
    idle: FiberMap.awaitEmpty(fibers),
  }
}
