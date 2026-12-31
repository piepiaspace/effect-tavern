// Startup hydration state: tracks whether the two-tier boot succeeded, degraded on secondary snapshots, or failed on
// core library snapshots, using only machine-readable status and snapshot keys (never translated strings or raw errors).
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"

export type CoreSnapshotKey = "stories" | "cards"

export type SecondarySnapshotKey =
  | "locals"
  | "personas"
  | "appearance"
  | "packs"
  | "agents"
  | "providers"
  | "hats"
  | "names"
  | "chats"

export type BootSnapshotKey = CoreSnapshotKey | SecondarySnapshotKey

export type BootStatus = "ready" | "degraded" | "failed"

export interface BootState {
  readonly status: BootStatus
  readonly failed: readonly BootSnapshotKey[]
  readonly retrying: boolean
  readonly dismissed: boolean
}

export const INITIAL_BOOT_STATE: BootState = {
  status: "ready",
  failed: [],
  retrying: false,
  dismissed: false,
}

export const bootState = Atom.make<BootState>(INITIAL_BOOT_STATE).pipe(Atom.keepAlive)

export const setBootState = (next: BootState): void => {
  registry.set(bootState, next)
}

export const dismissBootBanner = (): void => {
  registry.update(bootState, (prev) => (prev.dismissed ? prev : { ...prev, dismissed: true }))
}
