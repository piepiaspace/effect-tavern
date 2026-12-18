import { effectiveDock, type DockSlot } from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import { createMemo, createSignal, Show } from "solid-js"
import { inRoot } from "../atom.ts"
import { storyCard } from "../card-view.ts"
import { t } from "../i18n.ts"
import { Dock } from "../icons.tsx"
import { Tip } from "../tooltip.tsx"
import { createHeadViews } from "./head-views.tsx"
import { stageShown } from "./stage-chrome.tsx"
import { sameViews } from "./surfaces.tsx"

// The reader's docks by slot, none while its stage shows; and the side dock below the wide breakpoint (viewport.ts
// `wide`): a drawer over the reader, the same element in the same place as the column it is on a wide screen, so no
// frame in it ever reloads. Closed by default; the strip's key opens it (shell.tsx), the key, Escape or a press outside
// it closes it (shell-surfaces.tsx).
const docks = inRoot(() => {
  const all = createHeadViews(() => storyCard.current, "dock")
  const at = (slot: DockSlot) =>
    createMemo(() => (stageShown() ? [] : all().filter((v) => effectiveDock(v) === slot)), { equals: sameViews })
  return { side: at("side"), top: at("top"), bottom: at("bottom") }
})
/** The docks the reader mounts at `slot`. */
export const docksAt = (slot: DockSlot): (() => readonly ViewSpec[]) => docks[slot]
const docked = () => docks.side().length > 0
const [open, setOpen] = createSignal(false)
/** The drawer is open; meaningless on a wide screen, where the column always shows. */
export { open as dockOpen }
export const closeDock = () => setOpen(false)

/** The drawer's key in the narrow strip, while a side dock is mounted. */
export const DockKey = () => (
  <Show when={docked()}>
    <Tip
      label={t("side.dock")}
      class="icon"
      aria-controls="side-dock"
      aria-expanded={open() ? "true" : "false"}
      onClick={() => setOpen((o) => !o)}
    >
      <Dock />
    </Tip>
  </Show>
)
