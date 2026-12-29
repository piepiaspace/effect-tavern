// The sidebar's way one level up, at the left of its top strip: from a space to the shelf, from the shelf to home. Beside
// the stage the sidebar and the stage are one address, so the shelf is home's and one step up is both. Floated over the
// stage (the phone's drawer, the desktop's folded sidebar) the shelf is only looked over, with what is under it left as
// it is, and the same key is then the way home. On home's own shelf there is no level above: the shelf's name stands there.
import { createEffect, Show } from "solid-js"
import { Prev } from "./icons.tsx"
import { t } from "./i18n.ts"

let step: (() => void) | undefined
/** The step up to the shelf of the sidebar on screen, for a stroke that takes it (swipe.ts); none while it stands there. */
export const toShelf = (): (() => void) | undefined => step

export const LevelUp = (props: {
  /** Where the key leads; none on home's own shelf. */
  to: "shelf" | "home" | null
  /** Another card has a turn running. */
  busy: boolean
  onUp: () => void
}) => {
  createEffect(
    () => props.to === "shelf",
    (below) => {
      if (!below) return
      const mine = () => props.onUp()
      step = mine
      return () => {
        if (step === mine) step = undefined
      }
    },
  )
  return (
    <Show when={props.to} fallback={<span class="layer-label">{t("side.allCards")}</span>}>
      <button type="button" class="back-shelf" onClick={() => props.onUp()}>
        <Prev aria-hidden="true" />
        <span>{props.to === "home" ? t("home.tab") : t("side.allCards")}</span>
        <Show when={props.to === "shelf" && props.busy}>
          <i class="busy-dot" role="status" aria-label={t("side.otherBusy")} />
        </Show>
      </button>
    </Show>
  )
}
