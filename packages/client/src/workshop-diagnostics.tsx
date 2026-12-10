import { For, Show } from "solid-js"
import { ask, Modal, type DialogHandle } from "./controls.tsx"
import { type Key, t } from "./i18n.ts"

export const NOTICE: Record<"refused" | "failed" | "changed", Key> = {
  refused: "workshop.refused",
  failed: "workshop.failed",
  changed: "workshop.changed",
}

export type UnsavedStanding = { is: "changed" } | { is: "refused" | "failed"; why: string }

type DiagnosticLine = {
  readonly key: string
  readonly rule?: string
  readonly path?: string
  readonly message: string
}

const DIAG_LINE = /^(?:error|warn)\s+(\S+)\s+([^:]+):\s*(.*)$/

const parseDiagnostics = (why: string): DiagnosticLine[] =>
  why
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, i) => {
      const m = DIAG_LINE.exec(line)
      return m ? { key: `${i}:${line}`, rule: m[1], path: m[2], message: m[3] } : { key: `${i}:${line}`, message: line }
    })

export const WorkshopDiagnosticsModal = (props: {
  controller: DialogHandle
  notice: UnsavedStanding | null
  onRetry: () => void
  onReread: () => void
}) => (
  <Modal title={t("workshop.errorDetails")} controller={props.controller}>
    <Show when={props.notice}>
      {(n) => (
        <>
          <div class="drawer-body flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 pb-3">
            <p class="m-0 text-footnote text-ink-2">{t(NOTICE[n().is])}</p>
            <Show when={n().is !== "changed"}>
              <ul class="flex flex-col gap-2 m-0 p-0 list-none">
                <For
                  each={parseDiagnostics(((s: UnsavedStanding) => ("why" in s ? s.why : ""))(n()))}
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
                      <p class="m-0 text-footnote text-ink-1 wrap-anywhere">{d().message}</p>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </div>
          <div class="modal-foot flex items-center justify-end gap-2 px-4 py-3">
            <Show when={n().is !== "changed"}>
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
