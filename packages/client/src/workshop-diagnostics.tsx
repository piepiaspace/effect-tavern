import { For, Show } from "solid-js"
import { ask, Modal, type DialogHandle } from "./controls.tsx"
import { type Key, t } from "./i18n.ts"
import type { CardDiagnostic } from "./response.ts"

export const NOTICE: Record<"refused" | "failed" | "changed", Key> = {
  refused: "workshop.refused",
  failed: "workshop.failed",
  changed: "workshop.changed",
}

export type UnsavedStanding =
  | { is: "changed" }
  | { is: "refused"; diagnostics: readonly CardDiagnostic[] }
  | { is: "failed" }

const diagnosticsOf = (s: UnsavedStanding): readonly CardDiagnostic[] => (s.is === "refused" ? s.diagnostics : [])

export const WorkshopDiagnosticsModal = (props: {
  controller: DialogHandle
  notice: UnsavedStanding | null
  onRetry: () => void
  onReread: () => void
  onClose: () => void
}) => (
  <Modal title={t("workshop.errorDetails")} controller={props.controller} onClose={props.onClose}>
    <Show when={props.notice}>
      {(n) => (
        <>
          <div class="drawer-body flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 pb-3">
            <p class="m-0 text-footnote text-ink-2">{t(NOTICE[n().is])}</p>
            <Show when={diagnosticsOf(n()).length > 0}>
              <ul class="flex flex-col gap-2 m-0 p-0 list-none">
                <For
                  each={diagnosticsOf(n()).map((d, i) => ({
                    ...d,
                    key: `${i}:${d.rule ?? ""}:${d.path ?? ""}:${d.message}`,
                  }))}
                  keyed={(d) => d.key}
                >
                  {(d) => (
                    <li class="flex flex-col gap-1 p-3 rounded-base bg-surface-2">
                      <Show when={d().rule || d().path}>
                        <div class="flex flex-wrap items-center gap-2 text-caption">
                          <Show when={d().rule}>
                            {(rule) => (
                              <span class="px-1.5 py-0.5 rounded-sm bg-danger-soft text-danger font-mono">
                                {rule()}
                              </span>
                            )}
                          </Show>
                          <Show when={d().path}>
                            {(path) => <span class="font-mono text-ink-3 break-all">{path()}</span>}
                          </Show>
                        </div>
                      </Show>
                      <p class="m-0 text-footnote text-ink wrap-anywhere">{d().message}</p>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </div>
          <div class="modal-foot flex items-center justify-end gap-2 px-4 py-3">
            <Show when={n().is === "failed"}>
              <button type="button" class="btn sm" onClick={() => props.onRetry()}>
                {t("workshop.retry")}
              </button>
            </Show>
            <button
              type="button"
              class="btn sm"
              onClick={() =>
                n().is === "changed"
                  ? props.onReread()
                  : ask(t("workshop.confirmReread"), props.onReread, "workshop.reread")
              }
            >
              {t("workshop.reread")}
            </button>
          </div>
        </>
      )}
    </Show>
  </Modal>
)
