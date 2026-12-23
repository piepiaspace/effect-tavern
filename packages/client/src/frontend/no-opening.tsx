import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { Show } from "solid-js"
import { t } from "../i18n.ts"
import { Stage } from "../icons.tsx"
import { openingView } from "./opens.ts"

/** The card's page where an opening would be read, on a card that has none: the view that opens its stories, or that
 *  nothing does. */
export const NoOpening = (props: { readonly card: CardView | null | undefined }) => (
  <div class="well empty min-h-0 flex flex-col items-center justify-center text-center text-ink-3">
    <Show when={openingView(props.card)} fallback={<p class="text-body leading-body">{t("card.noOpening")}</p>}>
      {(v) => (
        <p class="inline-flex items-center gap-2 text-body leading-body text-ink-2 [&_svg]:size-(--icon-sm) [&_svg]:flex-none">
          <Stage aria-hidden="true" />
          {t("card.stageOpens", { name: v().label ?? v().id })}
        </p>
      )}
    </Show>
  </div>
)
