// Wire calls for player token themes (/themes, #183), kept out of wire.ts to respect its line budget.
import type { RoutePayload } from "@effect-tavern/runtime/src/api.ts"
import type { ThemeId } from "@effect-tavern/runtime/src/ids.ts"
import type { Theme } from "@effect-tavern/runtime/src/theme.ts"
import { request } from "./route.ts"
import { registry } from "./store.ts"
import { syncActiveTheme, themes } from "./theme-engine.ts"

let lastWrite = Promise.resolve()

const isThemeRecord = (x: unknown): x is Theme =>
  typeof x === "object" && x !== null && typeof (x as { id?: unknown }).id === "string"

const parseThemes = async (res: Response): Promise<readonly Theme[]> => {
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = await res.json()
  if (!Array.isArray(data) || !data.every(isThemeRecord)) throw new Error("themes:invalid")
  return data
}

export const fetchThemes = async (): Promise<void> => {
  const list = await parseThemes(await request("GET /themes"))
  registry.set(themes, list)
  syncActiveTheme(list)
}

export const putTheme = (id: ThemeId, body: RoutePayload<"PUT /themes/:id">): Promise<void> =>
  (lastWrite = lastWrite
    .catch(() => {})
    .then(async () => {
      const list = await parseThemes(await request("PUT /themes/:id", { params: { id }, payload: body }))
      registry.set(themes, list)
      syncActiveTheme(list)
    }))

export const deleteTheme = (id: string): Promise<void> =>
  (lastWrite = lastWrite
    .catch(() => {})
    .then(async () => {
      const list = await parseThemes(await request("DELETE /themes/:id", { params: { id } }))
      registry.set(themes, list)
      syncActiveTheme(list)
    }))
