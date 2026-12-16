// Browser-side helpers for `test/ui.ts` fixtures: the hold / fail / request-log gates in front of the real
// `/__media/<sha256>.<ext>` route (`/__media-control`), and `/__result`. A file is named `<card dir>/<bundle path>`
// (e.g. `ferry/crossings/misty-pier-2.webp`), as the harness installed it.

export type MediaRequestRecord = {
  /** The pool URL requested (`/__media/<sha256>.<ext>`). */
  url: string
  /** The file's name in the fixtures (`ferry/crossings/misty-pier-1.webp`), or the URL when the harness never packed it. */
  name: string
  /** `/<name>`, for substring checks (e.g. `"/ferry/crossings/misty-pier-1.webp"`). */
  path: string
  /** HTTP status sent (`200`, `206`, `404`), or `null` while suspended on a hold gate. */
  status: number | null
  /** Whether this request matched an active hold gate on arrival. */
  held: boolean
}

export type MediaControlState = {
  /** Total `/__media/*` requests recorded since start or last `clear`. */
  count: number
  /** Per-URL request counter keyed by pool URL. */
  counts: Record<string, number>
  /** Ordered log of recorded `/__media/*` requests. */
  requests: MediaRequestRecord[]
  /** Active hold patterns. */
  holding: string[]
  /** Pool URLs of in-flight requests currently suspended on a hold gate. */
  pending: string[]
  /** Active 404 fail patterns. */
  failing: string[]
}

export type MediaControlCommand = {
  /** Hold matching `/__media/*` responses open until released (a file's name, its pool URL, or a trailing `*`). */
  hold?: string | readonly string[]
  /** Remove matching hold pattern(s) and release matching in-flight held responses (`true` or `"*"` releases all). */
  release?: string | readonly string[] | boolean
  /** Return HTTP 404 on matching `/__media/*` requests (`false` clears all fail patterns). */
  fail?: string | readonly string[] | boolean
  /** Remove specific pattern(s) from the 404 fail set. */
  unfail?: string | readonly string[]
  /** Reset state: `true` clears request log + hold/fail rules (releasing pending holds); `"requests"` or `"rules"` scopes it. */
  clear?: boolean | "requests" | "rules"
  /** Read current request log and control state (always returned by `mediaControl`). */
  requests?: boolean
}

export type FixtureResultPayload = {
  failures: string[]
  snapshot?: unknown[]
}

// Captured before any fixture replaces `globalThis.fetch` with `tracked(...)` or a stand-in server.
const rawFetch = globalThis.fetch.bind(globalThis)
const frame = () => new Promise<number>((r) => requestAnimationFrame(r))

/** Control `/__media/*` hold gates, controllable 404 paths, and request-log inspection on `test/ui.ts`. */
export const mediaControl = async (command: MediaControlCommand = {}): Promise<MediaControlState> => {
  const mutates =
    command.hold !== undefined ||
    command.release !== undefined ||
    command.fail !== undefined ||
    command.unfail !== undefined ||
    command.clear !== undefined
  const response = mutates
    ? await rawFetch("/__media-control", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(command),
      })
    : await rawFetch("/__media-control")
  if (!response.ok) {
    throw new Error(`/__media-control failed with HTTP ${response.status}`)
  }
  return (await response.json()) as MediaControlState
}

/** Poll `/__media-control` once per animation frame until `ok(state)` holds (`null` on timeout). */
export const waitForMedia = async (
  ok: (state: MediaControlState) => unknown,
  ms = 3000,
): Promise<MediaControlState | null> => {
  const end = performance.now() + ms
  for (;;) {
    const state = await mediaControl({ requests: true })
    if (ok(state)) return state
    if (performance.now() > end) return null
    await frame()
  }
}

/** Report fixture completion to `test/ui.ts` via `POST /__result` without colliding with `/api/*` or `/__media-control`. */
export const postResult = async (payload: FixtureResultPayload): Promise<void> => {
  const result = { failures: payload.failures, snapshot: payload.snapshot ?? [] }
  Object.assign(globalThis, { fixture: { result } })
  if (location.protocol === "file:") return
  await rawFetch("/__result", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(result),
  })
}
