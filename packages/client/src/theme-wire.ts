// The appearance on the wire (/appearance), kept out of wire.ts to respect its line budget. A pick shows at once and is
// written behind it, whole and one write at a time: picks made while a write is on its way go out as the last of them.
import { type AppearancePrefs, resolveAppearance } from "@effect-tavern/runtime/src/theme.ts"
import { registry } from "./atom.ts"
import { ensureSlice, reuseSlice, trackSlice } from "./boot-slices.ts"
import { req } from "./route.ts"
import { appearance, applyAppearance } from "./theme-engine.ts"

/** What the server last answered: where a refused pick goes back to. */
let saved = registry.get(appearance)
let unsent: AppearancePrefs | undefined
let sending: Promise<void> | undefined
let picks = 0

export const loadAppearance = (): Promise<void> =>
  trackSlice("appearance", async () => {
    const before = picks
    const answer = resolveAppearance(await req("GET /appearance"))
    if (sending || picks !== before) return // picked meanwhile: the answer is older than the page
    saved = answer
    applyAppearance(answer)
  })
export const ensureAppearance = (): Promise<void> => ensureSlice("appearance", loadAppearance)
export const reuseAppearance = (): Promise<void> => reuseSlice("appearance", loadAppearance)

const send = async (): Promise<void> => {
  try {
    while (unsent) {
      const next = unsent
      unsent = undefined
      try {
        saved = resolveAppearance(await req("PUT /appearance", { payload: next }))
      } catch (e) {
        if (unsent) continue // the newer pick carries this one's fields too
        applyAppearance(saved)
        throw e
      }
    }
  } finally {
    sending = undefined
  }
}

/** Rejects when the server did not take the pick; the page is back on what the server holds by then. */
export const updateAppearance = (patch: Partial<AppearancePrefs>): Promise<void> => {
  picks++
  unsent = resolveAppearance({ ...registry.get(appearance), ...patch })
  applyAppearance(unsent)
  return (sending ??= send())
}
