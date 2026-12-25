import { NodeId } from "../ids.ts"
import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import { Effect, Queue, Stream } from "effect"
import { unsignalled, type TurnSignal } from "./signal.ts"
import type { Call, Event, Events, Phase, TurnError } from "../session.ts"

/** What a call reports through: its events, its exchanges, and whether the run is stopped. */
export type CallEmit = ((e: Event) => Effect.Effect<void>) & {
  observe: (phase: Phase, via?: "decision") => OnExchange
  /** Whether the run is stopped, read at once (`TurnSignal.stopped`). */
  stopped: () => boolean
}
/** `take`: the calls reported since the last take, for the action's next commit to file. */
export type Emit = CallEmit & { take: () => Call[]; mediaLease?: string }
/** The events an action causes, as a stream: the body runs forked, emitting as it goes; the stream ends when it does.
 *  A defect in the body (an invalid action found mid-turn, such as an unavailable invocation) fails the stream too;
 *  swallowing it would leave the stream open forever. The calls it reports are kept for its commits to file (`take`);
 *  whatever none took goes to `rest` as the body exits, however it exits (an interrupt too), with the last node the
 *  stream reported. */
export const emitting = (
  body: (emit: Emit) => Effect.Effect<unknown, TurnError>,
  rest: (calls: readonly Call[], last: NodeId | undefined) => void,
  signal: TurnSignal = unsignalled(),
): Events =>
  Stream.callback<Event, TurnError>((q) => {
    let serial = 0
    const calls: Call[] = []
    let last: NodeId | undefined
    const observe = (phase: Phase, via?: "decision"): OnExchange => {
      let attempt = 0
      const requests = new WeakMap<object, number>()
      return (exchange, model, request) => {
        if (exchange.kind === "request") {
          attempt = ++serial
          if (request) requests.set(request, attempt)
        }
        const correlated = request ? requests.get(request) : undefined
        Queue.offerUnsafe(q, {
          kind: "exchange",
          phase,
          attempt: correlated ?? attempt,
          model,
          exchange,
          ...(via && { via }),
        })
      }
    }
    const emit = Object.assign(
      (e: Event) =>
        Effect.suspend(() => {
          if (e.kind === "call") calls.push(e)
          else if (e.kind === "change" && e.node) last = e.node.id
          return Effect.asVoid(Queue.offer(q, e))
        }),
      { observe, take: () => calls.splice(0), stopped: signal.stopped },
    )
    return Effect.exit(body(emit).pipe(Effect.ensuring(Effect.sync(() => rest(calls.splice(0), last))))).pipe(
      Effect.andThen((x) => (x._tag === "Success" ? Queue.end(q) : Queue.failCause(q, x.cause))),
    )
  })
