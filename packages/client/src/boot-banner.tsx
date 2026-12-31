// Non-blocking alert banner shown over the stage when core startup succeeded but secondary workspace snapshots failed.
import { Show } from "solid-js"
import { bootState, dismissBootBanner } from "./boot-state.ts"
import { read } from "./bridge.ts"
import { t } from "./i18n.ts"
import { Close, Warning } from "./icons.tsx"
import { retryBoot } from "./pages.ts"

export const BootBanner = () => {
  const boot = read(bootState)
  return (
    <Show when={boot().status === "degraded" && !boot().dismissed}>
      <div role="alert" class="boot-banner">
        <Warning class="boot-banner-icon" aria-hidden="true" />
        <p class="boot-banner-text">{t("boot.degradedBody")}</p>
        <div class="boot-banner-actions">
          <button type="button" class="btn sm" disabled={boot().retrying} onClick={() => void retryBoot()}>
            {boot().retrying ? t("boot.retrying") : t("boot.retrySettings")}
          </button>
          <button type="button" class="icon sm" aria-label={t("boot.dismissNotice")} onClick={dismissBootBanner}>
            <Close aria-hidden="true" />
          </button>
        </div>
      </div>
    </Show>
  )
}
