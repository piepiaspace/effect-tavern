import type { JSX } from "@solidjs/web"
import { t } from "./i18n.ts"

/** Quiet shared loading surface for lazy pages, chat threads, and workshop cards. */
export const LoadingState = (props: { class?: JSX.ClassValue }) => (
  <div class={["loading-state", props.class]} role="status">
    <span class="loading-dot" aria-hidden="true" />
    <span>{t("common.loading")}</span>
  </div>
)
