import { Toast, ToastClose, ToastDescription, ToastRegion } from "@ui-sdk/solid/toast"
import { Close } from "./icons.tsx"
import { t } from "./i18n.ts"
import { toaster } from "./toast.ts"

export { notify } from "./toast.ts"

export const AppToasts = () => (
  <ToastRegion toaster={toaster} class="app-toasts" aria-label={t("common.notices")}>
    {(toast) => (
      <Toast class="app-toast pointer-events-auto flex items-center gap-2 max-w-[min(440px,100%)] py-2 pr-2 pl-3 rounded-card bg-surface-2 shadow-2 text-footnote leading-snug text-ink">
        <ToastDescription class="min-w-0">{toast.description}</ToastDescription>
        <ToastClose class="icon sm" aria-label={t("common.dismiss")}>
          <Close />
        </ToastClose>
      </Toast>
    )}
  </ToastRegion>
)
