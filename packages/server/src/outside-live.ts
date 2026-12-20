// The host's side of what a running client shares about callers from outside it (runtime outside.ts): what the player
// has focused, which the client says and the host holds for an outside agent to read (`tavern://ui/active`); what a
// catalog write changed, told to every running client and every agent watching a resource (execute.ts `ChangesRef`
// is `announce`); and the player's approval desk, where an outside call's question goes when its agent cannot ask its
// own user: a client on the live stream shows it, the player answers. With no client there, a question is answered
// none at once and the guard refuses: fail closed. A question stays open while its caller waits, whoever comes and
// goes; the caller leaving takes it back.
//
// One per tavern, in memory: a restart forgets the focus (until the client says it again) and every open question
// (their callers are gone with the process too).
import {
  OUTSIDE_DEFAULTS,
  OutsideSettings,
  type HeldFocus,
  type LibraryChange,
  type LiveFrame,
  type OutsideAsk,
  type UiFocus,
} from "@effect-tavern/runtime/src/outside.ts"
import { Deferred, Effect, Option, Queue, Schema, Stream } from "effect"
import type { Data } from "./data.ts"

/** What an agent's `subscriptions/listen` hears: the focus moved, or a write changed these. */
export type Watched =
  | { readonly kind: "focus" }
  | { readonly kind: "changed"; readonly changes: readonly LibraryChange[] }

const makeLive = () => {
  let held: HeldFocus = { focus: null, at: null }
  const clients = new Set<(frame: LiveFrame) => void>()
  const watchers = new Set<(e: Watched) => void>()
  const open = new Map<string, { readonly ask: OutsideAsk; readonly answer: Deferred.Deferred<boolean> }>()
  const tell = (frame: LiveFrame) => {
    for (const client of clients) client(frame)
  }
  const watched = (e: Watched) => {
    for (const w of watchers) w(e)
  }
  return {
    focus: (): HeldFocus => held,
    /** The client's word on the focus (none: nothing in front of the player). */
    setFocus: (focus: UiFocus | null) => {
      held = { focus, at: focus ? Date.now() : null }
      watched({ kind: "focus" })
    },
    /** A write's changes, to every client and every watching agent. */
    announce: (changes: readonly LibraryChange[]): Effect.Effect<void> =>
      Effect.sync(() => {
        if (!changes.length) return
        tell({ kind: "changed", changes })
        watched({ kind: "changed", changes })
      }),
    /** The player's answer to `ask`, or none at once when no client is there to show it. Interrupted (the caller
     *  gone), the question is taken back from every client. */
    ask: (ask: Omit<OutsideAsk, "id">): Effect.Effect<Option.Option<boolean>> =>
      Effect.suspend(() => {
        if (!clients.size) return Effect.succeed(Option.none<boolean>())
        const id = crypto.randomUUID()
        return Effect.gen(function* () {
          const answer = yield* Deferred.make<boolean>()
          const full: OutsideAsk = { id, ...ask }
          open.set(id, { ask: full, answer })
          tell({ kind: "ask", ask: full })
          const approved = yield* Deferred.await(answer)
          return Option.some(approved)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              open.delete(id)
              tell({ kind: "settled", id })
            }),
          ),
        )
      }),
    /** The player's answer from a client: whether the question was still open. */
    answer: (id: string, approved: boolean): boolean => {
      const q = open.get(id)
      if (!q) return false
      Effect.runSync(Deferred.succeed(q.answer, approved))
      return true
    },
    /** A client's live stream: the open questions first, then everything as it happens. */
    frames: (): Stream.Stream<LiveFrame> =>
      Stream.callback<LiveFrame>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const push = (frame: LiveFrame) => void Queue.offerUnsafe(queue, frame)
            for (const q of open.values()) push({ kind: "ask", ask: q.ask })
            clients.add(push)
            return push
          }),
          (push) =>
            Effect.sync(() => {
              clients.delete(push)
              if (!clients.size && held.focus) {
                held = { focus: null, at: null }
                watched({ kind: "focus" })
              }
            }),
        ),
      ),
    /** An agent's watch, until the returned call ends it. */
    watch: (on: (e: Watched) => void): (() => void) => {
      watchers.add(on)
      return () => void watchers.delete(on)
    },
  }
}
export type Live = ReturnType<typeof makeLive>

const readSettings = Schema.decodeUnknownOption(OutsideSettings)

/** The library's side of outside callers: the live hub, and the one setting (what they may do), read at each call. */
export const outsideOf = (data: Data) => ({
  live: makeLive(),
  settings: {
    read: (): OutsideSettings => Option.getOrElse(readSettings(data.outside.read()), () => OUTSIDE_DEFAULTS),
    write: (s: OutsideSettings): OutsideSettings => (data.outside.write(s), s),
  },
})
export type Outside = ReturnType<typeof outsideOf>
