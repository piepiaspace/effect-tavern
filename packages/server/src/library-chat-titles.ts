// The free chats' titles (library-chats.ts), asked of Sweep (runtime chat-title.ts): a chat with none gets
// one by itself once a run of it lands, and any chat one again when the player asks. Beside the run gate, so the next
// line never waits for a title, and off the trace, so the turn's requests stay the turn's. One request at a time for a
// chat, whoever asks: the rest join it. A title lands only over the one it was asked over, so a name the player gives
// meanwhile stands. Nobody asked for the first one, so with no model to ask it is passed over in silence; the player
// who asks is told.
import { ConnectionError, NoModel } from "@effect-tavern/provider/src/providers.ts"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatTitled } from "@effect-tavern/runtime/src/api-chats.ts"
import type { ChatSession } from "@effect-tavern/runtime/src/chat-session.ts"
import { askTitle, prepareTitle, titledTurns } from "@effect-tavern/runtime/src/chat-title.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { StoredChat } from "@effect-tavern/runtime/src/library.ts"
import { path, type Log } from "@effect-tavern/runtime/src/log.ts"
import { Cause, Effect, Exit, Fiber } from "effect"
import type { Data } from "./data.ts"
import type { connections } from "./library-connections.ts"

/** An open chat, as its title needs it. */
export interface Titling {
  readonly id: StoryId | undefined
  meta: StoredChat | undefined
  readonly session: ChatSession
  /** The turn and phase (`pending` on send vs `settled` after completion) when a title was last asked for by itself. */
  titledAt?: { readonly at: NodeId | null; readonly phase: "pending" | "settled" }
}
interface Asking {
  /** The title it may replace; null: none. */
  over: string | null
  fiber?: Fiber.Fiber<string | null>
}

export const chatTitles = ({
  data,
  conn,
  epoch,
  opened,
}: {
  data: Data
  conn: ReturnType<typeof connections>
  /** What the chats' calls name upstream, beside each one's id. */
  epoch: string
  opened: (id: StoryId) => Titling | undefined
}) => {
  const asking = new Map<StoryId, Asking>()
  /** Asks for a title; undefined when the conversation has no titleable turns yet. Throws when the work has no model it
   *  can reach. */
  const ask = (id: StoryId, log: Log<ChatTurn>, over: string | null): Asking | undefined => {
    const turns = titledTurns(path(log))
    if (!turns.length) return undefined
    const role = conn.agents()["builtin:sweep"]
    const model = conn.model(role, "title", undefined, `${epoch}-${id}`)
    const task: Asking = { over }
    asking.set(id, task)
    task.fiber = Effect.runFork(
      Effect.suspend(() => {
        const invocation = prepareTitle(role, model)
        return invocation.run(askTitle(model, turns, invocation))
      }).pipe(
        Effect.map((made) => {
          if (made === null) return null
          const title = data.chats.entitle(id, made, task.over)
          const h = opened(id)
          if (title !== undefined && h?.meta) h.meta = { ...h.meta, title }
          return title ?? null
        }),
        Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.succeed(null))),
        Effect.ensuring(
          Effect.sync(() => {
            if (asking.get(id) === task) asking.delete(id)
          }),
        ),
      ),
    )
    return task
  }
  /** A title for a chat with none: started concurrently on the first pending user turn, and retried once with the
   *  settled turn if that attempt yielded nothing (and again after later turns). */
  const auto = (h: Titling, log: Log<ChatTurn> = h.session.log): Asking | undefined => {
    const at = log.head
    const phase = at !== null && log.nodes.get(at)?.status === "pending" ? "pending" : "settled"
    if (h.id === undefined || !h.meta || h.meta.title !== null) return undefined
    const running = asking.get(h.id)
    if (running) return running
    if (h.titledAt?.at === at && h.titledAt.phase === phase) return undefined
    let task: Asking | undefined
    try {
      task = ask(h.id, log, null)
    } catch (e) {
      if (!(e instanceof NoModel || e instanceof ConnectionError)) throw e
      return undefined
    }
    if (task) h.titledAt = { at, phase }
    return task
  }
  return {
    auto,
    /** `POST /chats/:id/title`. `byItself`: the title it has, else the one on its way or a first one; else one made
     *  again over the title it has now. */
    title: async (id: StoryId, h: Titling, byItself: boolean): Promise<ChatTitled> => {
      const standing = h.meta?.title ?? null
      if (byItself && standing !== null) return { title: standing }
      const running = asking.get(id)
      if (running && !byItself) running.over = standing
      const task = running ?? (byItself ? auto(h) : ask(id, h.session.log, standing))
      if (!task?.fiber) return { title: null }
      const exit = await Effect.runPromise(Fiber.await(task.fiber))
      return { title: Exit.isSuccess(exit) ? exit.value : null }
    },
    /** The titles on their way for `ids` (unnamed, all) dropped: their chats are gone, or the library closes. */
    drop: (ids?: readonly StoryId[]) =>
      Effect.suspend(() =>
        Fiber.interruptAll((ids ?? [...asking.keys()]).flatMap((id) => asking.get(id)?.fiber ?? [])),
      ),
  }
}
