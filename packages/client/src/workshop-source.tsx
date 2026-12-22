// The card's source, read only: the text the shelf holds (what an export writes), the desk's draft saved into it first.
// The player's own edits happen on the other tabs, so what moves it here is the shelf: a retried save, a card read
// again, a write from elsewhere.
import type { CardId } from "@effect-tavern/runtime/src/ids.ts"
import { createEffect, createMemo, createSignal, Show } from "solid-js"
import { read } from "./bridge.ts"
import { Code } from "./code.tsx"
import { t } from "./i18n.ts"
import { cards } from "./library.ts"
import { cardSource } from "./wire.ts"
import { NOTICE, type UnsavedStanding } from "./workshop-diagnostics.tsx"

export const WorkshopSource = (props: {
  id: CardId
  /** Moves each time the page reads the card again. */
  installs: number
  desk: { readonly flush: () => Promise<boolean> } | null
  notice: UnsavedStanding | null
}) => {
  const shelf = read(cards)
  const [text, setText] = createSignal<string | null>(null)
  const [failed, setFailed] = createSignal(false)
  const [tries, setTries] = createSignal(0)
  const target = createMemo(() => ({ id: props.id, desk: props.desk, installs: props.installs }))
  const [ready, setReady] = createSignal<ReturnType<typeof target> | null>(null)
  // Subscribe to shelf writes only after the desk has finished its own save.
  createEffect(target, (current) => {
    let left = false
    void Promise.resolve(current.desk?.flush()).then(() => {
      if (!left) setReady(current)
    })
    return () => {
      left = true
    }
  })
  createEffect(
    () => (ready() === target() ? { id: target().id, shelf: shelf(), tries: tries() } : null),
    (request) => {
      if (!request) {
        setText(null)
        setFailed(false)
        return
      }
      const controller = new AbortController()
      const { signal } = controller
      void cardSource(request.id, signal).then(
        (yaml) => {
          if (signal.aborted) return
          setText(yaml)
          setFailed(false)
        },
        () => {
          if (signal.aborted) return
          setText(null) // what was read before may no longer be what the shelf holds
          setFailed(true)
        },
      )
      return () => controller.abort()
    },
  )
  return (
    <>
      <Show when={props.notice}>
        {(n) => (
          <p class="workshop-source-notice" role="status">
            {t(NOTICE[n().is])}
            <span>{t("workshop.sourceSaved")}</span>
          </p>
        )}
      </Show>
      <Show
        when={text() !== null}
        fallback={
          <div class="workshop-none flex flex-col flex-1 items-center justify-center gap-3 text-ink-3">
            <Show when={failed()} fallback={<p class="late m-0 text-footnote">{t("common.loading")}</p>}>
              <p class="m-0">{t("workshop.unreadable")}</p>
              <button type="button" class="btn sm" onClick={() => setTries((n) => n + 1)}>
                {t("workshop.retry")}
              </button>
            </Show>
          </div>
        }
      >
        <Code text={text()!} lang="yaml" />
      </Show>
    </>
  )
}
