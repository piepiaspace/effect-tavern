// The two takes of a turn's prose, as one small switch in its row: the feather is the narrator's, the spark is what polish
// made of it. It is there only on a turn that has both; the versions beside it (versions-picker.tsx) are other turns.
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { Switch, SwitchThumb } from "@ui-sdk/solid/switch"
import { createSignal, Show } from "solid-js"
import { read } from "./bridge.ts"
import { t } from "./i18n.ts"
import { Polish, Write } from "./icons.tsx"
import { turn } from "./turn.ts"
import { working } from "./turn-state.ts"

/** How long a passage drawn in the other wording takes to come in (reader.css `[data-retold]`), and a little over. */
const RETOLD_MS = 600

export const TakeSwitch = (props: { node: Node; n: number }) => {
  const busy = read(working)
  // the take asked for, until the story says it: the thumb goes with the finger
  const [asked, setAsked] = createSignal<boolean | null>(null)
  const polished = () => asked() ?? props.node.take === "polished"
  let settled: ReturnType<typeof setTimeout> | undefined
  const flip = (shown: boolean, details: { cancel: () => void }) => {
    if (busy()) return details.cancel()
    clearTimeout(settled)
    const section = document.getElementById(`node-${props.node.id}`)
    section?.setAttribute("data-retold", "")
    setAsked(shown)
    void turn
      .perform({ kind: "showPolished", node: props.node.id, shown })
      .catch(() => {}) // said where the row's failures are
      .finally(() => {
        setAsked(null)
        settled = setTimeout(() => section?.removeAttribute("data-retold"), RETOLD_MS)
      })
  }
  return (
    <Show when={props.node.take}>
      <Switch
        class="take"
        checked={polished()}
        disabled={busy() && asked() === null}
        aria-label={t("readings.polishedOf", { n: props.n })}
        data-tip={polished() ? t("readings.polished") : t("readings.original")}
        onCheckedChange={flip}
      >
        <SwitchThumb class="thumb" />
        <Write aria-hidden="true" />
        <Polish aria-hidden="true" />
      </Switch>
    </Show>
  )
}
