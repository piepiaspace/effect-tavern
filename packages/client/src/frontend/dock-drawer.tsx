import { createSignal, Show } from "solid-js"
import { t } from "../i18n.ts"
import { Dock } from "../icons.tsx"
import { Tip } from "../tooltip.tsx"

// The side dock below the wide breakpoint (viewport.ts `wide`): a drawer over the reader, the same element in the same
// place as the column it is on a wide screen, so no frame in it ever reloads. Closed by default; the strip's key opens
// it (shell.tsx), the key, Escape or a press outside it closes it (shell-surfaces.tsx).
const [docked, setDocked] = createSignal(false)
const [open, setOpen] = createSignal(false)
/** The drawer is open; meaningless on a wide screen, where the column always shows. */
export { open as dockOpen }
export const setSideDocked = (on: boolean) => {
  setDocked(on)
  if (!on) setOpen(false)
}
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
