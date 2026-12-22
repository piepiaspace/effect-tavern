import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import type { JSX } from "@solidjs/web"
import { createEffect, createSignal, For, Show } from "solid-js"
import { blurField, dialogHandle } from "./controls.tsx"
import { t } from "./i18n.ts"
import { notify } from "./toast.ts"
import { Close, Clue, Plus } from "./icons.tsx"

export interface PackNotice {
  text: string
  error?: boolean
}

export const ROW_CLS = {
  primary: "polish-row-primary min-w-0 truncate text-body font-medium text-ink",
  note: "polish-row-note min-w-0 truncate text-footnote text-ink-3",
  meta: "polish-row-meta flex-none inline-flex items-baseline gap-2 justify-self-end whitespace-nowrap",
  tag: "text-caption text-ink-2 tabular-nums",
} as const

export const PROMPT_CLS = {
  empty: "m-0 py-12 text-center text-ink-3 text-footnote",
  palBox: "prompt-palette-box mb-1 rounded-[calc(var(--radius-card)+var(--space-2))] bg-alpha-1 overflow-hidden",
  palHead:
    "prompt-palette-head w-full flex items-center gap-3 min-h-[44px] py-2 px-5 rounded-none text-ink text-start cursor-pointer",
  palTrig:
    "prompt-palette-card-trigger w-full flex items-center justify-between gap-3 min-h-[42px] py-2 px-3 rounded-none text-ink text-start cursor-pointer",
  palCard: "prompt-palette-card rounded-card bg-surface-2 overflow-hidden",
  caret: "prompt-palette-caret flex-none w-[14px] h-[14px] text-ink-3",
  secTab: "prompt-sec-tab truncate py-1 rounded-none text-footnote max-w-[12rem]",
  secRail: "prompt-sec-rail flex items-center flex-wrap gap-y-1 gap-x-4 pt-2 pb-1",
  hint: "prompt-hint-input block w-full py-2 border-0 bg-transparent text-footnote leading-body resize-none",
  editor:
    "prompt-editor-textarea flex-[1_0_auto] w-full pt-1 pb-4 border-0 bg-transparent text-ink text-field leading-prose resize-none outline-none overflow-hidden wrap-anywhere",
  canvas: "prompt-modal-canvas scroller flex-1 min-h-0 w-full",
  canvasIn:
    "prompt-modal-canvas-in flex flex-col min-h-full w-full max-w-measure mx-auto pt-3 px-6 pb-[calc(var(--space-5)+var(--safe-bottom))] min-[72rem]:pt-6",
  pop: "prompt-pop flex flex-col gap-3 p-4 origin-top-right",
  popGroup: "prompt-pop-group flex flex-col gap-2",
  popLabel: "text-caption font-semibold text-ink-2",
  grab: "prompt-grab flex-none w-9 h-1 mt-2 mx-auto rounded-pill bg-alpha-3 min-[72rem]:hidden",
  scrolledBtn:
    "prompt-scrolled-btn w-full flex items-center gap-2 py-1.5 px-4 min-[72rem]:px-6 rounded-none bg-surface-1 text-start cursor-pointer",
  peekDot: "prompt-peek-dot flex-none w-1.5 h-1.5 rounded-pill",
  peekMeta: "prompt-peek-meta flex-none ml-auto text-caption text-ink-3 tabular-nums whitespace-nowrap",
  modalHead:
    "prompt-modal-head flex flex-wrap-reverse items-center flex-none gap-x-2 min-h-[46px] px-4 min-[72rem]:gap-3 min-[72rem]:px-6",
  titleIn:
    "prompt-title-input w-full py-1 border-0 bg-transparent text-ink text-title font-semibold leading-tight tracking-[-0.02em] outline-none",
  secTitle:
    "prompt-sec-title-input flex-1 min-w-0 py-1 border-0 bg-transparent text-ink text-heading font-[550] leading-tight outline-none",
} as const

/** Shared modal-editor state, pack-switch reset, and async save/delete epoch guard for Pack Workbench tabs. */
export function usePackEditor<T>(packId: () => string, options?: { onReset?: () => void }) {
  const [editing, setEditing] = createSignal<T | null>(null)
  const [formError, setFormError] = createSignal<string | null>(null)
  const [notice, setNotice] = createSignal<PackNotice | null>(null)
  const [saving, setSaving] = createSignal(false)
  const dlg = dialogHandle()

  let epoch = 0
  let prevPackId: string | undefined
  createEffect(packId, (id) => {
    if (prevPackId === undefined) {
      prevPackId = id
      return
    }
    if (id === prevPackId) return
    prevPackId = id
    epoch++
    dlg.close()
    setEditing(null)
    setFormError(null)
    setNotice(null)
    setSaving(false)
    options?.onReset?.()
  })

  const bump = () => {
    epoch++
  }

  const open = (next: T) => {
    epoch++
    blurField()
    setNotice(null)
    setFormError(null)
    setSaving(false)
    options?.onReset?.()
    setEditing(() => next)
    void dlg.open()
  }

  const onClose = () => {
    epoch++
    setEditing(null)
    setFormError(null)
    setSaving(false)
    options?.onReset?.()
  }

  const beginSave = (failMsg = t("common.saveFailed")) => {
    if (saving()) return null
    const cur = epoch
    setFormError(null)
    setSaving(true)
    return async (work: Promise<unknown>): Promise<boolean> => {
      try {
        await work
        return cur === epoch
      } catch {
        if (cur === epoch) notify.error(failMsg)
        return false
      } finally {
        if (cur === epoch) setSaving(false)
      }
    }
  }

  const onMoved = () => {
    epoch++
    dlg.close()
  }

  return {
    editing,
    setEditing,
    formError,
    setFormError,
    notice,
    setNotice,
    saving,
    dlg,
    bump,
    open,
    onClose,
    beginSave,
    onMoved,
  }
}

const TOOLBAR_CLASSES = {
  polish: {
    toolbar: "polish-toolbar flex-none bg-surface-1",
    toolbarIn: "polish-toolbar-in flex flex-wrap items-center max-w-measure-max mx-auto",
    filterBtn: "polish-filter-btn inline-flex items-baseline gap-1 py-1 rounded-none whitespace-nowrap",
    filterCount: "polish-filter-count text-caption text-ink-3 tabular-nums",
    search: "polish-search",
    addBtn: "flex-none",
  },
  prompt: {
    toolbar: "prompt-toolbar flex-none bg-surface-1",
    toolbarIn: "prompt-toolbar-in flex flex-wrap items-center max-w-measure-max mx-auto",
    filterBtn: "prompt-filter-btn inline-flex items-baseline gap-1 py-1 rounded-none whitespace-nowrap",
    filterCount: "prompt-filter-count text-caption text-ink-3 tabular-nums",
    search: "prompt-search",
    addBtn: "flex-none rounded-pill max-[44rem]:ml-auto",
  },
} as const

export const PackToolbar = <F extends string>(props: {
  variant?: "polish" | "prompt"
  filters: readonly F[]
  filter: F
  onFilter: (f: F) => void
  filterLabel: (f: F) => string
  filterGroupLabel: string
  counts: Record<F, number>
  query: string
  onQuery: (q: string) => void
  searchPlaceholder: string
  searchLabel: string
  addLabel: string
  addDisabled?: boolean
  onAdd: () => void
  transfer?: JSX.Element
}) => {
  const cls = () => TOOLBAR_CLASSES[props.variant ?? "polish"]
  return (
    <search class={cls().toolbar}>
      <div class={cls().toolbarIn}>
        <div class="workbench-filters" role="group" aria-label={props.filterGroupLabel}>
          <For each={props.filters}>
            {(f) => (
              <Button
                class={cls().filterBtn}
                aria-label={props.variant === "prompt" ? undefined : props.filterLabel(f)}
                aria-pressed={props.filter === f ? "true" : "false"}
                onClick={() => (blurField(), props.onFilter(f))}
              >
                <span>{props.filterLabel(f)}</span>
                <span class={[cls().filterCount, "tabular-nums"]}>{props.counts[f]}</span>
              </Button>
            )}
          </For>
        </div>

        <label class={cls().search}>
          <Clue aria-hidden="true" />
          <Input
            type="search"
            enterkeyhint="search"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            placeholder={props.searchPlaceholder}
            aria-label={props.searchLabel}
            value={props.query}
            onValueChange={(v) => props.onQuery(v)}
            onKeyDown={(e) => {
              if (e.isComposing || e.keyCode === 229) return
              if (e.key !== "Escape") return
              e.preventDefault()
              props.onQuery("")
              e.currentTarget.blur()
            }}
          />
          <Show when={props.query.length > 0}>
            <Button
              class="icon sm flex-none -me-1"
              aria-label={t("prompts.clearSearch")}
              onClick={() => props.onQuery("")}
            >
              <Close aria-hidden="true" />
            </Button>
          </Show>
        </label>

        <div class="inline-flex items-center flex-none gap-2">
          <Button class={["btn", cls().addBtn]} disabled={props.addDisabled} onClick={props.onAdd}>
            <Plus aria-hidden="true" />
            <span>{props.addLabel}</span>
          </Button>
          {props.transfer}
        </div>
      </div>
    </search>
  )
}

export const PackDirectory = <F extends string>(props: {
  label: string
  filters: readonly F[]
  filter: F
  onFilter: (f: F) => void
  filterLabel: (f: F) => string
  counts: Record<F, number>
  query: string
  onQuery: (q: string) => void
  searchPlaceholder?: string
  searchLabel?: string
  addLabel: string
  onAdd: () => void
  transfer?: JSX.Element
  notice: PackNotice | null
  hasAny: boolean
  totalShown: number
  emptyText: string
  noMatchText?: string
  children: JSX.Element
}) => (
  <section class="wpanel gap-0 p-0" aria-label={props.label}>
    <PackToolbar
      filters={props.filters}
      filter={props.filter}
      onFilter={props.onFilter}
      filterLabel={props.filterLabel}
      filterGroupLabel={t("polish.filterLabel")}
      counts={props.counts}
      query={props.query}
      onQuery={props.onQuery}
      searchPlaceholder={props.searchPlaceholder ?? t("writing.searchEntries")}
      searchLabel={props.searchLabel ?? t("writing.searchEntries")}
      addLabel={props.addLabel}
      onAdd={props.onAdd}
      transfer={props.transfer}
    />

    <div class="scroller flex-1 min-h-0">
      <div class="flex flex-col max-w-measure-max mx-auto pt-3 px-4 pb-8 max-[42rem]:px-3 max-[42rem]:pb-6 gap-6">
        <Show when={props.notice}>
          {(n) => (
            <p
              class={{ tag: true, warn: n().error, "h-auto whitespace-normal py-1": !n().error, "self-start": true }}
              role={n().error ? "alert" : "status"}
            >
              {n().text}
            </p>
          )}
        </Show>

        <Show
          when={props.hasAny}
          fallback={
            <div class="flex flex-col items-center justify-center gap-3 py-8 px-4 text-ink-3 text-footnote text-center">
              <p class="m-0">{props.emptyText}</p>
            </div>
          }
        >
          <Show
            when={props.totalShown > 0}
            fallback={
              <p class="m-0 py-6 text-ink-3 text-footnote text-center">{props.noMatchText ?? t("prompts.noMatch")}</p>
            }
          >
            {props.children}
          </Show>
        </Show>
      </div>
    </div>
  </section>
)

export const PackSection = (props: { count: number; head?: string; listClass?: string; children: JSX.Element }) => (
  <Show when={props.count > 0}>
    <div class="flex flex-col">
      <Show when={props.head}>
        <div class="flex items-baseline gap-2 pt-1 pb-2 text-caption font-[550] text-ink-3">
          <span>{props.head}</span>
          <span class="tabular-nums">{props.count}</span>
        </div>
      </Show>
      <div class={props.listClass ?? ["flex", "flex-col", "gap-2"]}>{props.children}</div>
    </div>
  </Show>
)

export const PromptScrolledBar = (props: {
  open: boolean
  enabled: boolean
  title: string
  untitled: boolean
  section?: string
  meta: string
  onBackToTop: () => void
}) => (
  <div
    class="prompt-scrolled-bar"
    data-open={props.open ? "true" : "false"}
    data-disabled={props.enabled ? "false" : "true"}
    inert={!props.open}
  >
    <div>
      <button
        type="button"
        class={PROMPT_CLS.scrolledBtn}
        onClick={(e) => {
          e.currentTarget.blur()
          props.onBackToTop()
        }}
      >
        <span class={PROMPT_CLS.peekDot} data-on={props.enabled ? "true" : "false"} aria-hidden="true" />
        <span
          class={{
            "truncate text-footnote": true,
            "text-ink-3 font-[450]": props.untitled,
            "text-ink font-[550]": !props.untitled,
          }}
        >
          {props.title}
        </span>
        <Show when={props.section}>
          {(sec) => <span class="flex-[0_1_auto] min-w-0 truncate text-caption text-ink-3">/ {sec()}</span>}
        </Show>
        <span class={PROMPT_CLS.peekMeta}>{props.meta}</span>
      </button>
    </div>
  </div>
)
