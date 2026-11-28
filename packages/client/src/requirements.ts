// The per-card supplement as the Writing page edits it, pure over a `Layer` / `Local` row:
// one always-on tail entry under a fixed id (`extra`) in `Local.entries` (the rest of the row's entries stay as they
// are). Clearing its text removes the entry.
import type { Layer, PackEntry } from "@effect-tavern/runtime/src/layer.ts"

export const EXTRA = "extra"

export const extraOf = (r: Partial<Layer> | undefined): string => r?.entries?.find((e) => e.id === EXTRA)?.text ?? ""

export const withExtra = <R extends Layer>(r: R, text: string): R => {
  const rest = (r.entries ?? []).filter((e) => e.id !== EXTRA)
  const trimmed = text.trim()
  const entry: PackEntry | undefined = trimmed
    ? {
        id: EXTRA,
        text: trimmed,
        at: "tail",
        activation: "always",
        access: { model: true, player: false },
        residency: "window",
      }
    : undefined
  const list = entry ? [...rest, entry] : rest
  const { entries: _, ...base } = r
  return (list.length ? { ...base, entries: list } : base) as R
}
