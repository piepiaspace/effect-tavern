// How long a run has worked (#370), for the line beside the orb: the time this page has watched it go, never less than
// what the protocol has settled (its finished model requests, its tools, the thought being written), so a run picked up
// halfway starts from what it had done. It stands still while the run waits for the player: that is not its time.
import type { ChatLiveTurn } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { createEffect, createSignal, untrack } from "solid-js"

/** The work a turn's own records account for: the requests ended, each tool's own time, and the thinking of the request
 *  still going on. */
export const settledMs = (turn: Pick<ChatLiveTurn, "steps"> & { readonly stats?: ChatLiveTurn["stats"] }): number => {
  const ended = turn.stats?.steps ?? 0
  return turn.steps.reduce(
    (sum, { parts }, i) =>
      parts.reduce(
        (ms, p) =>
          ms + (p.type === "tool-call" ? (p.call.ms ?? 0) : p.type === "reasoning" && i >= ended ? (p.ms ?? 0) : 0),
        sum,
      ),
    turn.stats?.ms ?? 0,
  )
}

export const useRunClock = (turn: () => ChatLiveTurn, going: () => boolean): (() => number | undefined) => {
  const [shown, setShown] = createSignal<number>()
  let own: number | undefined
  createEffect(going, (on) => {
    if (!on) return
    own ??= settledMs(untrack(turn))
    let last = performance.now()
    const pass = () => {
      const now = performance.now()
      own = Math.max(own! + now - last, settledMs(untrack(turn)))
      last = now
    }
    const id = setInterval(() => {
      pass()
      setShown(own)
    }, 1000)
    return () => {
      clearInterval(id)
      pass()
    }
  })
  return shown
}
