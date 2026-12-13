import { createToaster } from "@ui-sdk/solid/toast"

export const toaster = createToaster({ duration: 4000 })

const HINT_STORAGE_KEY = "tavern:toast-hints"
export const HINT_COOLDOWN_MS = 24 * 60 * 60 * 1000
const seenHints = new Map<string, number>()

const readSeen = (): Record<string, number> => {
  try {
    const raw = globalThis.localStorage?.getItem(HINT_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

const writeSeen = (record: Record<string, number>): void => {
  try {
    globalThis.localStorage?.setItem(HINT_STORAGE_KEY, JSON.stringify(record))
  } catch {
    // storage may be unavailable or full; the in-memory map still guards the session
  }
}

const lastHintAt = (key: string): number | undefined => {
  const mem = seenHints.get(key)
  const stored = readSeen()[key]
  if (mem === undefined) return stored
  if (stored === undefined) return mem
  return Math.max(mem, stored)
}

const markHintSeen = (key: string, now: number): void => {
  seenHints.set(key, now)
  const next = readSeen()
  next[key] = now
  writeSeen(next)
}

export const notify = {
  info: (description: string, id?: string): void => {
    toaster.info({ id: id ?? `info:${description}`, description })
  },
  error: (description: string, id?: string): void => {
    toaster.error({ id: id ?? `error:${description}`, description, duration: 5000 })
  },
  /** Advisory hint toast: deduplicated by key and silenced for `cooldownMs` (default 24h) once shown. */
  hint: (key: string, description: string, cooldownMs = HINT_COOLDOWN_MS, now = Date.now()): boolean => {
    const prev = lastHintAt(key)
    if (prev !== undefined && now - prev < cooldownMs) return false
    markHintSeen(key, now)
    toaster.info({ id: `hint:${key}`, description })
    return true
  },
  dismiss: (): void => {
    toaster.dismiss()
  },
}
