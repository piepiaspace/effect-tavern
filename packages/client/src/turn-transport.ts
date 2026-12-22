import type { WireCommand } from "@effect-tavern/runtime/src/session-command.ts"
import type { RunId } from "@effect-tavern/runtime/src/ids.ts"

export interface Ends {
  lost?: (heard: boolean) => void
  idle?: (revision?: string) => void
  done?: () => void
  /** `code`: the refusal's; `stale-revision` (nothing ran) is not told to the reader, its sender reads again;
   *  `aborted`: the stream was closed here (a story left, a reconnect, a checkout after it), and nothing failed. */
  fail?: (message: string, code?: string) => void
  /** The run the stream reads, named by the server: an action's first event, an attach's snapshot. */
  run?: (id: RunId) => void
}

export interface Transport {
  send: (action: WireCommand, ends: Ends) => () => void // returns what closes the stream
  attach: (ends: Ends) => () => void // the turn in flight, if any; returns what closes the stream
  stop: (runId?: RunId) => Promise<"withdrawn" | "halted" | null> // the run named, or whatever runs now
  nodes?: () => Promise<void> // the story's timeline read again (wire.ts `fetchNodes`)
  whenActive?: (go: () => void) => (() => void) | void // `go` once the page is watched (host.ts); returns what calls it off when queued
  notifyError?: (msg: string) => void
  notifyInfo?: (msg: string) => void
}
