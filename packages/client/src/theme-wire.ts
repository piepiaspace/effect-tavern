// Wire calls for player token themes (/themes, #183), kept out of wire.ts to respect its line budget.
import type { ThemeId } from "@effect-tavern/runtime/src/ids.ts"
import type { Theme, ThemeConfig } from "@effect-tavern/runtime/src/theme.ts"
import { registry } from "./store.ts"
import { syncActiveTheme, themes } from "./theme-engine.ts"

const base = "/api"
const themeAt = (id: string) => `${base}/themes/${encodeURIComponent(id)}`
let lastWrite = Promise.resolve()

const jsonReq = (method: "PUT", body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
})

const isThemeRecord = (x: unknown): x is Theme =>
  typeof x === "object" && x !== null && typeof (x as { id?: unknown }).id === "string"

const parseThemes = async (res: Response): Promise<readonly Theme[]> => {
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = await res.json()
  if (!Array.isArray(data) || !data.every(isThemeRecord)) throw new Error("themes:invalid")
  return data
}

export const fetchThemes = async (): Promise<void> => {
  const list = await parseThemes(await fetch(`${base}/themes`))
  registry.set(themes, list)
  syncActiveTheme(list)
}

export const putTheme = (id: ThemeId, body: { name: string; config: ThemeConfig; default?: boolean }): Promise<void> =>
  (lastWrite = lastWrite
    .catch(() => {})
    .then(async () => {
      const list = await parseThemes(await fetch(themeAt(id), jsonReq("PUT", body)))
      registry.set(themes, list)
      syncActiveTheme(list)
    }))

export const deleteTheme = (id: string): Promise<void> =>
  (lastWrite = lastWrite
    .catch(() => {})
    .then(async () => {
      const list = await parseThemes(await fetch(themeAt(id), { method: "DELETE" }))
      registry.set(themes, list)
      syncActiveTheme(list)
    }))
