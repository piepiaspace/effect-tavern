import assert from "node:assert/strict"
import { flush } from "solid-js"
import { test } from "vite-plus/test"
import type { Host, UpdateState } from "../src/host.ts"

let current: UpdateState = {
  status: "idle",
  platform: "desktop",
  currentVersion: "0.15.1",
  supportsAutoDownload: true,
  autoCheck: true,
  autoDownload: false,
}
const stateListeners = new Set<(s: UpdateState) => void>()
const openListeners = new Set<() => void>()
const calls: string[] = []

const fakeHost: Host = {
  save: async () => true,
  copy: async () => {},
  appearance: { get: async () => "system", set: async () => {} },
  locale: {
    get: async () => "system",
    set: async () => {},
    resolved: () => undefined,
    onResolved: () => () => {},
  },
  updater: {
    state: async () => current,
    onState: (listener) => {
      stateListeners.add(listener)
      return () => stateListeners.delete(listener)
    },
    onOpen: (listener) => {
      openListeners.add(listener)
      return () => openListeners.delete(listener)
    },
    check: async () => {
      calls.push("check")
      current = { ...current, status: "available", version: "0.16.0", notes: "- Added updater" }
      return current
    },
    download: async () => {
      calls.push("download")
    },
    install: async () => {
      calls.push("install")
    },
    setPrefs: async (prefs) => {
      calls.push("setPrefs")
      current = {
        ...current,
        autoCheck: prefs.autoCheck ?? current.autoCheck,
        autoDownload: prefs.autoDownload ?? current.autoDownload,
      }
      return current
    },
    openInstallPermissionSettings: async () => {
      calls.push("openInstallPermissionSettings")
    },
  },
  active: { now: () => true, on: () => () => {} },
  recovered: false,
}
;(globalThis as { tavernHost?: Host }).tavernHost = fakeHost

const {
  checkForUpdates,
  downloadPercent,
  formatVersionTag,
  hasAvailableUpdate,
  setUpdatePrefs,
  updateDisabledKey,
  updateErrorKey,
  updateState,
} = await import("../src/updater.ts")
const { formatBytes } = await import("../src/bytes.ts")

test("updater formatting and error/disabled key mapping", () => {
  assert.equal(formatVersionTag("0.16.0"), "v0.16.0")
  assert.equal(formatVersionTag("v0.16.0"), "v0.16.0")
  assert.equal(formatVersionTag(""), "—")
  assert.equal(formatBytes(0), "0 B")
  assert.equal(formatBytes(512), "512 B")
  assert.equal(formatBytes(1536), "1.5 KB")
  assert.equal(formatBytes(2 * 1024 * 1024), "2.0 MB")
  assert.equal(updateErrorKey("signature_mismatch"), "updater.errorSignatureMismatch")
  assert.equal(updateErrorKey("checksum_mismatch"), "updater.errorChecksumMismatch")
  assert.equal(updateErrorKey("unknown"), "updater.errorCheckFailed")
  assert.equal(updateDisabledKey("dev"), "updater.disabledDev")
  assert.equal(updateDisabledKey("readonly"), "updater.disabledReadonly")
  assert.equal(updateDisabledKey(undefined), "updater.disabledUnsupported")
})

test("updater state reacts to host events, checks, and preference changes", async () => {
  assert.equal(hasAvailableUpdate(), false)
  await checkForUpdates()
  assert.equal(updateState().status, "available")
  assert.equal(updateState().version, "0.16.0")
  assert.equal(hasAvailableUpdate(), true)

  for (const listener of stateListeners) {
    listener({ ...current, status: "downloading", downloaded: 25, total: 100 })
  }
  flush()
  assert.equal(downloadPercent(updateState()), 25)
  assert.equal(hasAvailableUpdate(), false)

  for (const listener of stateListeners) {
    listener({ ...current, status: "downloaded", downloaded: 100, total: 100 })
  }
  flush()
  assert.equal(hasAvailableUpdate(), true)

  await setUpdatePrefs({ autoCheck: false, autoDownload: true })
  assert.equal(updateState().autoCheck, false)
  assert.equal(updateState().autoDownload, true)
  assert.deepEqual(calls, ["check", "setPrefs"])
})
