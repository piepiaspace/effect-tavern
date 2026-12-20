// The host seam (#226). The page runs in a browser, or in the standalone app (packages/app), whose host puts
// `tavernHost` on the global (packages/app/web/host.ts). Whatever differs between the two is asked for here and
// nowhere else: a file saved, text copied, the appearance picked, whether the window is the active one. A module
// that wants one of these imports it from here and never looks for the host itself.
import { createSignal } from "solid-js"

export type Appearance = "system" | "light" | "dark"
export type LocalePick = "system" | "zh-CN" | "en"
export type UpdateStatus = "idle" | "available" | "downloading" | "downloaded" | "up_to_date" | "error" | "disabled"
export type UpdateDisabledReason = "dev" | "readonly" | "unsupported"
export interface UpdateState {
  status: UpdateStatus
  platform: "desktop" | "android" | "none"
  currentVersion: string
  version?: string
  notes?: string
  date?: string
  downloaded?: number
  total?: number
  disabledReason?: UpdateDisabledReason
  errorCode?: string
  error?: string
  lastCheckedAt?: string
  supportsAutoDownload: boolean
  autoCheck: boolean
  autoDownload: boolean
  needsInstallPermission?: boolean
  /** a check in flight; status keeps the last known result meanwhile */
  checking?: boolean
}
export interface UpdatePrefs {
  autoCheck?: boolean
  autoDownload?: boolean
}
/** The desktop app's loopback for outside agents (packages/app loopback.go), as its settings show it. */
export interface LoopbackState {
  /** false where the app has none (phones) */
  available: boolean
  enabled: boolean
  listening: boolean
  /** kept from the first turning on; `url` and `token` are what a client is given */
  port?: number
  url?: string
  token?: string
  /** why a loopback turned on is not listening */
  problem?: "port-busy" | "failed"
}
export interface Host {
  /** The user picks where the file goes: false when they cancelled, a throw when it failed. */
  save(file: Blob, name: string): Promise<boolean>
  /** Text onto the system clipboard; `concealed` marks a secret for clipboard managers. */
  copy(text: string, options?: { concealed?: boolean }): Promise<void>
  appearance: { get(): Promise<Appearance>; set(a: Appearance): Promise<void> }
  locale: {
    get(): Promise<LocalePick>
    set(l: LocalePick): Promise<void>
    /** Synchronously resolved language from the native host (mygo.locale), when available. */
    resolved(): string | undefined
    /** Fires when the host's resolved language changes (mygo:locale). */
    onResolved(listener: (tag: string) => void): () => void
  }
  updater: {
    state(): Promise<UpdateState>
    onState(listener: (state: UpdateState) => void): () => void
    /** Fires when a native menu action asks the UI to open the update view. */
    onOpen(listener: () => void): () => void
    check(): Promise<UpdateState>
    download(): Promise<void>
    install(): Promise<void>
    setPrefs(prefs: UpdatePrefs): Promise<UpdateState>
    openInstallPermissionSettings(): Promise<void>
  }
  /** Whether the app's window is active now, and its changes. */
  active: { now(): boolean; on(listener: (active: boolean) => void): () => void }
  /** This load replaced a page whose process the system ended: come back where the player was. */
  recovered: boolean
  /** True when the native window already margins the web view clear of system bars and cutouts (Android). */
  insetsHandled?: boolean
  /** The app's loopback for outside agents: absent in a browser. Each change answers the state it leaves. */
  loopback?: {
    state(): Promise<LoopbackState>
    setEnabled(on: boolean): Promise<LoopbackState>
    /** 0 asks the system for a free port */
    setPort(port: number): Promise<LoopbackState>
    renewToken(): Promise<LoopbackState>
  }
}

/** The app's host, when the page runs in one. */
export const host = (): Host | undefined => (globalThis as { tavernHost?: Host }).tavernHost

/** Marks `:root` when running in the standalone app host (and when the host window already insets the web view, so
 *  CSS `--safe-*` tokens do not double-pad). */
const syncHostRoot = (): void => {
  if (typeof document === "undefined" || !document.documentElement?.dataset) return
  const h = host()
  if (h) document.documentElement.dataset["host"] = "app"
  else delete document.documentElement.dataset["host"]
  if (h?.insetsHandled) document.documentElement.dataset["hostInsets"] = "true"
  else delete document.documentElement.dataset["hostInsets"]
}
syncHostRoot()

let saving = false
/** Runs one native save dialog at a time so a quick second tap before the picker opens cannot queue two dialogs. */
export const runHostSave = async (work: (h: Host) => Promise<boolean>): Promise<boolean> => {
  const h = host()
  if (!h || saving) return false
  saving = true
  try {
    return await work(h)
  } finally {
    saving = false
  }
}

/** A file the page made (a pack, the lexicon, an export fetched), saved: handed to the app's host, where the player
 *  picks the place and may cancel (false), or downloaded by the browser, which asks nothing the page hears of (true). */
export const saveFile = async (file: Blob, name: string): Promise<boolean> => {
  if (host()) return runHostSave((h) => h.save(file, name))
  const url = URL.createObjectURL(file)
  Object.assign(document.createElement("a"), { href: url, download: name }).click()
  URL.revokeObjectURL(url)
  return true
}

/** Text onto the clipboard, and whether it got there: through the host where there is one (a web view's own
 *  clipboard wants a tap still fresh, and a key is fetched between the tap and the write), else the browser's, which
 *  a plain-http page off localhost (a phone on the LAN) does not have. A caller says "copied" only on true. */
export const copyText = async (text: string, options?: { concealed?: boolean }): Promise<boolean> => {
  try {
    const h = host()
    if (h) await h.copy(text, options)
    else if (typeof navigator !== "undefined" && navigator.clipboard) await navigator.clipboard.writeText(text)
    else return false
    return true
  } catch {
    return false // refused (no permission, no user activation): nothing was copied
  }
}

// Whether the player is at this page: it is on screen (not a hidden tab, not an app in the background) and its window
// is the one their input goes to. The app's host knows its window; a browser page hears focus and blur.
const shown = () => typeof document === "undefined" || document.visibilityState !== "hidden"
const focused = () => host()?.active.now() ?? (typeof document === "undefined" || (document.hasFocus?.() ?? true))
const [active, setActive] = createSignal(shown() && focused())
/** This window, this page, is the active one: what plays or animates only while watched reads it. */
export { active }
const waiting = new Set<() => void>()
/** `go` once the page is the active one: at once when it is now, else when it next becomes so. Returns what calls it
 *  off. Read from the page itself, not the signal: a write to it lands a microtask later. */
export const whenActive = (go: () => void): (() => void) | undefined => {
  if (shown() && focused()) {
    go()
    return undefined
  }
  waiting.add(go)
  return () => void waiting.delete(go)
}
if (typeof document !== "undefined") {
  const sync = () => {
    const now = shown() && focused()
    setActive(now)
    if (now)
      for (const go of waiting) {
        waiting.delete(go)
        go()
      }
  }
  document.addEventListener?.("visibilitychange", sync)
  const h = host()
  if (h) h.active.on(sync)
  else if (typeof window !== "undefined") {
    window.addEventListener("focus", sync)
    window.addEventListener("blur", sync)
  }
}
