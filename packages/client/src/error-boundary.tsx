import type { JSX } from "@solidjs/web"
import { Errored } from "solid-js"
import { Warning } from "./icons.tsx"
import { t } from "./i18n.ts"

/** Top-level recovery boundary around `<App />` so an uncaught render error never white-screens the app. */
export const RootBoundary = (props: { children: JSX.Element; reload?: () => void }) => (
  <Errored
    fallback={(_err, reset) => (
      <div class="root-fallback">
        <div role="alert" class="error root-error">
          <Warning aria-hidden="true" />
          <div class="body">
            <h1>{t("app.crashTitle")}</h1>
            <p>{t("app.crashHint")}</p>
            <div class="boundary-actions">
              <button type="button" class="btn sm primary" onClick={reset}>
                {t("common.retry")}
              </button>
              <button
                type="button"
                class="btn sm"
                onClick={() => (props.reload ? props.reload() : window.location.reload())}
              >
                {t("common.reload")}
              </button>
            </div>
          </div>
        </div>
      </div>
    )}
  >
    {props.children}
  </Errored>
)

/** Stage-level recovery boundary inside `<Shell>` so a crash in `<Reader>` or `<Home>` leaves navigation usable. */
export const StageBoundary = (props: { overlay?: boolean; children: JSX.Element }) => (
  <Errored
    fallback={(_err, reset) => (
      <div class={{ "stage-fallback": true, overlay: !!props.overlay }}>
        <div role="alert" class="error">
          <Warning aria-hidden="true" />
          <div class="body">
            <p>{t("app.stageCrash")}</p>
          </div>
          <button type="button" class="btn sm" onClick={reset}>
            {t("common.retry")}
          </button>
        </div>
      </div>
    )}
  >
    {props.children}
  </Errored>
)
