import { createDialogController } from "@ui-sdk/solid/dialog"
import { createSignal, untrack } from "solid-js"
import { host, type UpdatePrefs, type UpdateState } from "./host.ts"
import { t, type Key } from "./i18n.ts"
import { registry } from "./atom.ts"
import { stories } from "./library.ts"
import { working } from "./turn-state.ts"
import { notify } from "./toast.ts"

export const RELEASES_URL = "https://github.com/piepiaspace/effect-tavern/releases"

const INITIAL_STATE: UpdateState = {
  status: "idle",
  platform: "none",
  currentVersion: "",
  supportsAutoDownload: false,
  autoCheck: true,
  autoDownload: false,
}

const [updateState, setUpdateState] = createSignal<UpdateState>(INITIAL_STATE)
export { updateState }

/** A whole download is drawn in no less than this, and each report is caught up with over about `CATCH_UP`: reports come
 *  some 120 ms apart, and a small update is whole within a few. */
const SWEEP = 1000
const CATCH_UP = 160
let told = INITIAL_STATE
let drawn = 0 // how much of the download is drawn, 0 to 1
let frame: number | undefined
let last = 0

const drawsAtOnce = (): boolean =>
  typeof requestAnimationFrame === "undefined" || window.matchMedia("(prefers-reduced-motion: reduce)").matches

const goal = (): number => (told.status === "downloaded" ? 1 : Math.min(1, (told.downloaded ?? 0) / told.total!))

const draw = (): void => {
  const now = performance.now()
  const gap = goal() - drawn
  const dt = Math.min(now - last, 50)
  last = now
  const step = Math.min(Math.abs(gap) * (1 - Math.exp(-dt / CATCH_UP)), dt / SWEEP)
  drawn = Math.abs(gap) < 0.005 ? goal() : drawn + Math.sign(gap) * step
  const there = drawn === goal()
  frame = there ? undefined : requestAnimationFrame(draw)
  setUpdateState(
    there && told.status === "downloaded" ? told : { ...told, status: "downloading", downloaded: drawn * told.total! },
  )
}

/** The host's state, as the page shows it: a download's progress is drawn towards what was reported rather than set to
 *  it, and an update that is ready says so once its download is drawn whole. */
const show = (next: UpdateState): void => {
  const drawing = untrack(updateState).status === "downloading"
  told = next
  const moves =
    (next.status === "downloading" || (next.status === "downloaded" && drawing)) && !!next.total && !drawsAtOnce()
  if (!moves) {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    drawn = 0
    setUpdateState(next)
    return
  }
  if (frame !== undefined) return
  last = performance.now()
  frame = requestAnimationFrame(draw)
}

export const updateDialog = createDialogController()
let dialogOpen = false

const notifyUpdate = (description: string, type: "info" | "error" = "info"): void => {
  if (type === "error") notify.error(description, "updater")
  else notify.info(description, "updater")
}

export const openUpdateDialog = (): void => {
  dialogOpen = true
  void updateDialog.open()
}

export const closeUpdateDialog = (): void => {
  dialogOpen = false
  void updateDialog.close()
}

export const markUpdateDialogClosed = (): void => {
  dialogOpen = false
}

export const hasAvailableUpdate = (): boolean => {
  const s = updateState().status
  return s === "available" || s === "downloaded"
}

export const formatVersionTag = (v: string | null | undefined): string => {
  if (!v) return "—"
  return /^\d/.test(v) ? `v${v}` : v
}

export const formatBytes = (n: number): string => {
  if (!Number.isFinite(n) || n <= 0) return "0 B"
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export const downloadPercent = (s: UpdateState): number | null => {
  if (s.status !== "downloading" || !s.total || s.total <= 0) return null
  return Math.max(0, Math.min(100, Math.round(((s.downloaded ?? 0) / s.total) * 100)))
}

/** Its last byte in, a download is still checked and put in place. */
export const downloadLabel = (s: UpdateState): string => {
  const pct = downloadPercent(s)
  if (pct === null) return t("updater.downloading")
  return pct === 100 ? t("updater.preparing") : t("updater.downloadingPct", { pct: String(pct) })
}

export const updateErrorKey = (code: string | undefined): Key => {
  switch (code) {
    case "checksum_mismatch":
      return "updater.errorChecksumMismatch"
    case "download_failed":
      return "updater.errorDownloadFailed"
    case "install_failed":
      return "updater.errorInstallFailed"
    case "invalid_apk":
      return "updater.errorInvalidApk"
    case "package_mismatch":
      return "updater.errorPackageMismatch"
    case "signature_mismatch":
      return "updater.errorSignatureMismatch"
    case "version_not_newer":
      return "updater.errorVersionNotNewer"
    default:
      return "updater.errorCheckFailed"
  }
}

export const updateDisabledKey = (reason: UpdateState["disabledReason"]): Key => {
  switch (reason) {
    case "dev":
      return "updater.disabledDev"
    case "readonly":
      return "updater.disabledReadonly"
    default:
      return "updater.disabledUnsupported"
  }
}

/** True when any story has a turn currently in flight (or the active reader is streaming/settling). */
export const hasRunningTurn = (): boolean => {
  if (registry.get(working)) return true
  const lib = registry.get(stories)
  return Boolean(lib?.stories.some((s) => s.busy !== null))
}

let wired = false
export const ensureUpdaterWired = (): void => {
  if (wired) return
  const h = host()
  if (!h?.updater) return
  wired = true
  h.updater.onState((next) => {
    const failed = next.status === "error" && (told.status === "downloading" || told.status === "downloaded")
    show(next)
    if (failed && !dialogOpen) notifyUpdate(t(updateErrorKey(next.errorCode)), "error")
  })
  h.updater.onOpen(() => {
    const cur = untrack(updateState)
    if (
      cur.status === "available" ||
      cur.status === "downloading" ||
      cur.status === "downloaded" ||
      cur.status === "disabled"
    ) {
      openUpdateDialog()
      return
    }
    void checkForUpdates({ toast: true, openIfAvailable: true })
  })
  void h.updater
    .state()
    .then(show)
    .catch(() => {})
}

ensureUpdaterWired()

export const checkForUpdates = async (options?: { toast?: boolean; openIfAvailable?: boolean }): Promise<void> => {
  const u = host()?.updater
  if (!u) return
  ensureUpdaterWired()
  try {
    const next = await u.check()
    show(next)
    if (options?.openIfAvailable && (next.status === "available" || next.status === "downloaded")) {
      openUpdateDialog()
    } else if (options?.toast) {
      if (next.status === "up_to_date") notifyUpdate(t("updater.upToDate"))
      else if (next.status === "error") notifyUpdate(t(updateErrorKey(next.errorCode)), "error")
    }
  } catch {
    // Host broadcasts error state; fall back to refreshing state snapshot if needed.
    void u
      .state()
      .then((s) => {
        show(s)
        if (options?.toast && s.status === "error") notifyUpdate(t(updateErrorKey(s.errorCode)), "error")
      })
      .catch(() => {})
  }
}

export const downloadUpdate = async (): Promise<void> => {
  const u = host()?.updater
  if (!u) return
  ensureUpdaterWired()
  try {
    await u.download()
  } catch {
    notify.error(t("common.saveFailed"))
    void u
      .state()
      .then(show)
      .catch(() => {})
  }
}

export const installUpdate = async (): Promise<void> => {
  const u = host()?.updater
  if (!u) return
  ensureUpdaterWired()
  try {
    await u.install()
  } catch {
    notify.error(t("common.saveFailed"))
    void u
      .state()
      .then(show)
      .catch(() => {})
  }
}

export const setUpdatePrefs = async (prefs: UpdatePrefs): Promise<void> => {
  const u = host()?.updater
  if (!u) return
  ensureUpdaterWired()
  try {
    const next = await u.setPrefs(prefs)
    show(next)
  } catch {
    notify.error(t("common.saveFailed"))
    void u
      .state()
      .then(show)
      .catch(() => {})
  }
}

export const openInstallPermissionSettings = async (): Promise<void> => {
  const u = host()?.updater
  if (!u) return
  try {
    await u.openInstallPermissionSettings()
  } catch {
    // Ignore platform errors; user can still grant permission manually in system settings.
  }
}
