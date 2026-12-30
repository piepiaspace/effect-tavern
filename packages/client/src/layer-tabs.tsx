// What the pack editor (packs.tsx) and the workshop share: keyboard blur helpers and the Save type.
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"

export type Save = (edit: (p: Layer) => Layer) => Promise<void>

export const leaveArea = (e: KeyboardEvent & { currentTarget: HTMLTextAreaElement }) => {
  if (e.isComposing || e.key !== "Escape") return
  e.preventDefault()
  e.currentTarget.blur()
}
export const leaveInput = (e: KeyboardEvent & { currentTarget: HTMLInputElement }) => {
  if (e.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return
  e.preventDefault()
  e.currentTarget.blur()
}
