import { Match, Show, Switch } from "solid-js"
import { Toast, ToastAction, ToastClose, ToastDescription, ToastRegion } from "@ui-sdk/solid/toast"
import { Check, Close, Clue, Warning } from "./icons.tsx"
import { t } from "./i18n.ts"
import { toaster } from "./toast.ts"

export { notify } from "./toast.ts"

export const AppToasts = () => (
  <ToastRegion
    toaster={toaster}
    side="top"
    align="center"
    maxVisible={1}
    class="app-toasts"
    aria-label={t("common.notices")}
  >
    {(toast) => (
      <Toast class="app-toast">
        <span class="app-toast-icon" aria-hidden="true">
          <Switch fallback={<Clue />}>
            <Match when={toast.type === "success"}>
              <Check />
            </Match>
            <Match when={toast.type === "error"}>
              <Warning />
            </Match>
          </Switch>
        </span>
        <ToastDescription class="app-toast-desc">{toast.description}</ToastDescription>
        <Show when={toast.action}>
          <ToastAction class="app-toast-action" />
        </Show>
        <ToastClose class="app-toast-close icon sm" aria-label={t("common.dismiss")}>
          <Close aria-hidden="true" />
        </ToastClose>
      </Toast>
    )}
  </ToastRegion>
)
