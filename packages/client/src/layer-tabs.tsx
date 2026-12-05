// What the pack editor (packs.tsx) and the Writing page (writing.tsx) share: keyboard blur helpers and the Save type.
// Kept lean so the lazily loaded Writing page does not carry the rest of the pack editor.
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
