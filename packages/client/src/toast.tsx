import { Show } from "solid-js"
import { Toast, ToastAction, ToastClose, ToastDescription, ToastRegion } from "@ui-sdk/solid/toast"
import { Close } from "./icons.tsx"
import { t } from "./i18n.ts"
import { toaster } from "./toast.ts"

export { notify } from "./toast.ts"

const keepUnfocused = (e: PointerEvent) => {
  if (!(e.target instanceof Element && e.target.closest("button, a"))) e.preventDefault()
}

export const AppToasts = () => (
  <ToastRegion
    toaster={toaster}
    side="top"
    align="center"
    maxVisible={1}
    shortcut={null}
    class="app-toasts"
    aria-label={t("common.notices")}
  >
    {(toast) => (
      <Toast class="app-toast" onPointerDown={keepUnfocused}>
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
