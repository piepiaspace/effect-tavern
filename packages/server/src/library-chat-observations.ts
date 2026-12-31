// The free chats' observing (runtime chat-observe.ts), asked of Sweep after a run of a chat lands. Beside the run gate, so
// the next line never waits for it, off the trace, and in either mode. One at a time for a chat: a turn that lands
// meanwhile is looked at when the one under way is done. Nobody asked for it, so with no model to ask, or a model that
// fails, it is passed over in silence and the conversation goes on over its window alone; a later turn asks again.
import { ConnectionError, NoModel } from "@effect-tavern/provider/src/providers.ts"
import { effectiveChatSettings } from "@effect-tavern/runtime/src/chat.ts"
import {
  askObservation,
  observationSlice,
  prepareObservation,
  type FailedObservation,
} from "@effect-tavern/runtime/src/chat-observe.ts"
import type { ChatSession } from "@effect-tavern/runtime/src/chat-session.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Cause, Effect, Fiber } from "effect"
import type { connections } from "./library-connections.ts"

interface Observing {
  /** The newest turn that landed while a stretch was being read. */
  next?: NodeId
  fiber?: Fiber.Fiber<void>
}

export const chatObservations = ({
  conn,
  epoch,
  settled,
}: {
  conn: ReturnType<typeof connections>
  /** What the chats' calls name upstream, beside each one's id. */
  epoch: string
  /** A chat's observing is over: nothing of it holds the chat open now. */
  settled: () => void
}) => {
  const observing = new Map<StoryId, Observing>()
  const failed = new Map<StoryId, FailedObservation>()

  /** Sweep and its model as they are set now; none when it has none it can reach. */
  const sweep = (id: StoryId) => {
    const role = conn.agents()["builtin:sweep"]
    try {
      const model = conn.model(role, "observe", undefined, `${epoch}-${id}`)
      return { model, invocation: prepareObservation(role, model) }
    } catch (e) {
      if (!(e instanceof NoModel || e instanceof ConnectionError)) throw e
      return undefined
    }
  }
  /** Every stretch due on the branch at `at`, then on the branch at whatever landed meanwhile. */
  const work = (id: StoryId, session: ChatSession, task: Observing, at: NodeId): Effect.Effect<void> =>
    Effect.suspend(() => {
      const ceiling = effectiveChatSettings(session.settings).window?.ceiling ?? null
      const slice = observationSlice(session.log, at, ceiling, failed.get(id))
      if (!slice) {
        const { next } = task
        delete task.next
        return next === undefined ? Effect.void : work(id, session, task, next)
      }
      const by = sweep(id)
      if (!by) return Effect.void
      return askObservation(by.model, slice, by.invocation).pipe(
        Effect.map((text) => {
          if (session.observe(slice, text)) failed.delete(id)
        }),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.sync(() => void failed.set(id, slice.unread)),
        ),
        Effect.andThen(work(id, session, task, at)),
      )
    })
  const drop = (id: StoryId) =>
    Effect.suspend(() => {
      failed.delete(id)
      const { fiber } = observing.get(id) ?? {}
      return fiber ? Fiber.interrupt(fiber) : Effect.void
    })

  return {
    /** Look at the branch a run of `session` just ended on. */
    auto: (id: StoryId | undefined, session: ChatSession): void => {
      const head = session.log.head
      const ceiling = effectiveChatSettings(session.settings).window?.ceiling ?? null
      if (id === undefined || head === null || ceiling === null) return
      const running = observing.get(id)
      if (running) {
        running.next = head
        return
      }
      const task: Observing = {}
      observing.set(id, task)
      task.fiber = Effect.runFork(
        work(id, session, task, head).pipe(
          Effect.ignoreCause,
          Effect.ensuring(
            Effect.sync(() => {
              if (observing.get(id) !== task) return
              observing.delete(id)
              settled()
            }),
          ),
        ),
      )
    },
    /** Whether a chat is being observed: its session is the one that writes, so it stays open. */
    running: (id: StoryId | undefined): boolean => id !== undefined && observing.has(id),
    /** All observing ended, nothing written: the library closes. */
    close: Effect.suspend(() =>
      Effect.forEach([...observing.keys()], drop, { concurrency: "unbounded", discard: true }),
    ),
    /** A chat's session was let go: it writes no more, since another may be opened over the same rows. */
    dropped: (id: StoryId | undefined): void => {
      if (id !== undefined) Effect.runFork(drop(id))
    },
  }
}
