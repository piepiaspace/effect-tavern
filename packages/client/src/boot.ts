// Two-tier startup snapshot loader and single-flight retry runner.
// Core snapshots (stories, cards) gate draft and tab restoration; secondary workspace snapshots degrade gracefully.
import { registry } from "./atom.ts"
import {
  bootState,
  setBootState,
  type BootSnapshotKey,
  type CoreSnapshotKey,
  type SecondarySnapshotKey,
} from "./boot-state.ts"
import { fetchChats } from "./chat-rows.ts"
import { loadAppearance } from "./theme-wire.ts"
import * as wire from "./wire.ts"

const CORE_LOADERS: ReadonlyArray<readonly [CoreSnapshotKey, () => Promise<unknown>]> = [
  ["stories", () => wire.fetchStories()],
  ["cards", () => wire.fetchCards()],
]

const SECONDARY_LOADERS: ReadonlyArray<readonly [SecondarySnapshotKey, () => Promise<unknown>]> = [
  ["locals", () => wire.fetchLocals()],
  ["personas", () => wire.fetchPersonas()],
  ["appearance", () => loadAppearance()],
  ["packs", () => wire.fetchPacks()],
  ["agents", () => wire.fetchAgents()],
  ["providers", () => wire.fetchProviders()],
  ["hats", () => wire.fetchHats()],
  ["names", () => wire.fetchNames()],
  ["chats", () => fetchChats()],
]

let bootInFlight: Promise<void> | null = null

const settleLoaders = async <K extends BootSnapshotKey>(
  loaders: ReadonlyArray<readonly [K, () => Promise<unknown>]>,
): Promise<K[]> => {
  const results = await Promise.allSettled(loaders.map(([, loadSnapshot]) => loadSnapshot()))
  const failed: K[] = []
  for (let i = 0; i < results.length; i++) {
    if (results[i].status === "rejected") failed.push(loaders[i][0])
  }
  return failed
}

export const runBoot = (onCoreReady: () => Promise<void>): Promise<void> => {
  if (bootInFlight) return bootInFlight
  const prev = registry.get(bootState)
  setBootState({ ...prev, retrying: true })
  const run = (async () => {
    const [coreFailed, secondaryFailed] = await Promise.all([
      settleLoaders(CORE_LOADERS),
      settleLoaders(SECONDARY_LOADERS),
    ])
    if (coreFailed.length > 0) {
      setBootState({
        status: "failed",
        failed: [...coreFailed, ...secondaryFailed],
        retrying: false,
        dismissed: false,
      })
      return
    }
    setBootState({
      status: secondaryFailed.length > 0 ? "degraded" : "ready",
      failed: secondaryFailed,
      retrying: false,
      dismissed: false,
    })
    await onCoreReady()
  })().finally(() => {
    bootInFlight = null
  })
  bootInFlight = run
  return run
}

export const runRetryBoot = (onCoreReady: () => Promise<void>): Promise<void> => {
  if (bootInFlight) return bootInFlight
  const current = registry.get(bootState)
  if (current.status === "ready" || current.retrying) return Promise.resolve()
  if (current.status === "failed") return runBoot(onCoreReady)
  const failedSet = new Set<BootSnapshotKey>(current.failed)
  const pending = SECONDARY_LOADERS.filter(([key]) => failedSet.has(key))
  if (!pending.length) {
    setBootState({ status: "ready", failed: [], retrying: false, dismissed: false })
    return Promise.resolve()
  }
  setBootState({ ...current, retrying: true })
  const run = (async () => {
    const stillFailed = await settleLoaders(pending)
    setBootState({
      status: stillFailed.length > 0 ? "degraded" : "ready",
      failed: stillFailed,
      retrying: false,
      dismissed: false,
    })
  })().finally(() => {
    bootInFlight = null
  })
  bootInFlight = run
  return run
}
