import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/solid/popover"
import { For, Show } from "solid-js"
import { read } from "../bridge.ts"
import { t } from "../i18n.ts"
import { Warning } from "../icons.tsx"
import { dismissFaults, faults } from "./faults.ts"

/** With the reader's keys while a view of the card has failed at something, and gone when none has: what each one said,
 *  its text free to copy. */
export const FaultsKey = (props: { readonly small?: boolean }) => {
  const all = read(faults)
  return (
    <Show when={all().length > 0}>
      <Popover>
        <PopoverTrigger
          class={{ icon: true, sm: props.small === true, "faults-key": true }}
          aria-label={t("side.faults")}
        >
          <Warning />
        </PopoverTrigger>
        <PopoverContent class="faults-pop scroller" align="end" sideOffset={6} collisionPadding={12}>
          <PopoverTitle class="sr-only">{t("side.faults")}</PopoverTitle>
          <ul>
            <For each={all()} keyed={false}>
              {(f) => (
                <li data-selectable>
                  <p class="where">
                    {f().view}
                    <Show when={f().line !== undefined}> · {t("side.faultLine", { n: f().line! })}</Show>
                  </p>
                  <p class="message">{f().message}</p>
                  <Show when={f().stack}>{(stack) => <pre class="stack">{stack()}</pre>}</Show>
                </li>
              )}
            </For>
          </ul>
          <button type="button" class="btn sm ghost" onClick={dismissFaults}>
            {t("side.clearFaults")}
          </button>
        </PopoverContent>
      </Popover>
    </Show>
  )
}
