// Coordinates boot epochs, in-flight/fresh-boot slice deduplication, and pre-network landing prediction from
// persisted tab state so cold starts fetch only critical slices and reloads avoid duplicate Settings reads.
import { PAGE_TIER } from "./stage-sync.ts"
import type { Page } from "./tab-state.ts"

export type BootSlice =
  | "cards"
  | "locals"
  | "personas"
  | "packs"
  | "agents"
  | "providers"
  | "hats"
  | "names"
  | "appearance"

interface SliceState {
  inflight?: Promise<void>
  epoch: number
  fetchedAt: number
}

const BOOT_FRESH_MS = 2_000
let bootEpoch = 0
const slices = new Map<BootSlice, SliceState>()
const loaders = new Map<BootSlice, () => Promise<void>>()
const stateOf = (key: BootSlice): SliceState => {
  let s = slices.get(key)
  if (!s) {
    s = { epoch: 0, fetchedAt: 0 }
    slices.set(key, s)
  }
  return s
}

/** Starts a new boot cycle so fresh-boot reuse applies only to reads from this load. */
export const beginBoot = (): void => {
  bootEpoch++
}

/** Tracks a direct fetch: always issues the request, shares its in-flight promise, and records completion on success. */
export const trackSlice = (key: BootSlice, run: () => Promise<void>): Promise<void> => {
  const s = stateOf(key)
  const epoch = bootEpoch
  const p = run().then(
    () => {
      if (s.inflight === p) s.inflight = undefined
      s.epoch = epoch
      s.fetchedAt = Date.now()
    },
    (err) => {
      if (s.inflight === p) s.inflight = undefined
      throw err
    },
  )
  s.inflight = p
  return p
}

/** Registers a named slice fetcher and returns a tracked wrapper for direct callers. */
export const registerSlice = (key: BootSlice, run: () => Promise<void>): (() => Promise<void>) => {
  const fn = () => trackSlice(key, run)
  loaders.set(key, fn)
  return fn
}

/** Reuses an in-flight read or one freshly completed in the current boot cycle; otherwise fetches anew. */
export const reuseSlice = (key: BootSlice, run: () => Promise<void>, maxAgeMs = BOOT_FRESH_MS): Promise<void> => {
  const s = stateOf(key)
  if (s.inflight) return s.inflight
  if (bootEpoch > 0 && s.epoch === bootEpoch && Date.now() - s.fetchedAt < maxAgeMs) return Promise.resolve()
  return run()
}

/** Ensures a deferred boot slice has landed at least once in the current boot cycle (no-op when boot() never ran). */
export const ensureSlice = (key: BootSlice, run: () => Promise<void>): Promise<void> => {
  if (bootEpoch === 0) return Promise.resolve()
  const s = stateOf(key)
  if (s.inflight) return s.inflight
  if (s.epoch === bootEpoch) return Promise.resolve()
  return run()
}

/** Ensures one or more registered boot slices have landed in the current boot cycle. */
export const ensureBootSlices = (...keys: readonly BootSlice[]): Promise<void> =>
  Promise.all(keys.map((k) => (loaders.has(k) ? ensureSlice(k, loaders.get(k)!) : Promise.resolve()))).then(() => {})

export interface PredictedLanding {
  readonly page: Page
  readonly hasChat: boolean
  readonly hasStory: boolean
  readonly hasCard: boolean
}

const isSavedPage = (p: unknown): p is Page =>
  (typeof p === "string" && p !== "inspect" && p !== "calls" && Object.hasOwn(PAGE_TIER, p)) ||
  (typeof p === "object" &&
    p !== null &&
    (typeof (p as { inspect?: unknown }).inspect === "number" || typeof (p as { calls?: unknown }).calls === "number"))

/** Predicts the active tab's landing page from raw localStorage JSON before any network calls start. */
export const predictLanding = (raw: string | null): PredictedLanding | null => {
  if (!raw) return null
  let parsed: { tabs?: unknown; active?: unknown }
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || !Array.isArray(parsed.tabs) || !parsed.tabs.length) return null
  const idx =
    typeof parsed.active === "number" && parsed.active >= 0 && parsed.active < parsed.tabs.length ? parsed.active : 0
  const saved = parsed.tabs[idx] as Record<string, unknown> | null | undefined
  if (!saved || typeof saved !== "object") return null
  const hasStory = typeof saved.story === "number"
  const hasCard = typeof saved.card === "string"
  const under = Array.isArray(saved.under) ? saved.under : []
  const page: Page = isSavedPage(saved.page)
    ? saved.page
    : saved.chat != null
      ? "chat"
      : hasStory
        ? "reader"
        : hasCard
          ? "card"
          : "home"
  const inWorkshop = page === "manuscript" || under.includes("manuscript")
  const hasChat = saved.chat != null || (inWorkshop && saved.beside != null)
  return { page, hasChat, hasStory, hasCard }
}
