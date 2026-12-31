// Shared provider readiness checks: whether any enabled provider lists a selectable model, what a missing-model
// action should say, and whether pressing it opens the guided provider setup dialog or routes to Settings -> Agents.
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import type { TaskRef } from "./agents.ts"
import { registry } from "./atom.ts"
import type { Key } from "./i18n.ts"
import { providers } from "./library.ts"
import { openProviderSetup } from "./provider-setup.tsx"
import { openSettings } from "./settings-navigation.ts"

export type SetupPresetId = "openai" | "anthropic" | "gemini" | "custom"
export interface SetupPreset {
  readonly id: SetupPresetId
  readonly label?: string
  readonly name: string
  readonly format: Format
  readonly url: string
}

export const SETUP_PRESETS: readonly SetupPreset[] = [
  { id: "openai", label: "OpenAI", name: "OpenAI", format: "openai-compatible", url: "https://api.openai.com" },
  { id: "anthropic", label: "Anthropic", name: "Anthropic", format: "anthropic", url: "https://api.anthropic.com" },
  {
    id: "gemini",
    label: "Gemini",
    name: "Gemini",
    format: "gemini",
    url: "https://generativelanguage.googleapis.com",
  },
  { id: "custom", name: "", format: "openai-compatible", url: "" },
]

export const setupPresetById = (id: SetupPresetId): SetupPreset =>
  SETUP_PRESETS.find((p) => p.id === id) ?? SETUP_PRESETS[0]

export const matchesModelQuery = (id: string, displayName: string, q: string): boolean => {
  const trimmed = q.trim().toLowerCase()
  return !trimmed || `${id} ${displayName}`.toLowerCase().includes(trimmed)
}

/** Whether an enabled provider lists at least one model to pick. */
export const anyModel = (list: readonly Provider[]): boolean => list.some((p) => p.enabled && p.models.length > 0)

/** What a missing-model action should say: set up a provider when none has models, else choose a model. */
export const missingModelLabel = (list: readonly Provider[]): Key =>
  anyModel(list) ? "app.chooseModel" : "app.goProviders"

/** Where a missing-model action goes: guided setup when no enabled provider has models, else Agents (or Providers). */
export const openMissingModel = (task?: TaskRef): void => {
  if (!anyModel(registry.get(providers))) openProviderSetup()
  else if (task) openSettings("agents", task.agent, task.work)
  else openSettings("providers")
}
