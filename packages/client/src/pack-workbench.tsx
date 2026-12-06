import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import type { JSX } from "@solidjs/web"
import { createEffect, createSignal, For, Show } from "solid-js"
import { blurField, dialogHandle } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Close, Clue, Plus } from "./icons.tsx"

export interface PackNotice {
  text: string
  error?: boolean
}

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

  const beginSave = () => {
    if (saving()) return null
    const cur = epoch
    setFormError(null)
    setSaving(true)
    return async (work: Promise<unknown>): Promise<boolean> => {
      try {
        await work
        return cur === epoch
      } catch {
        if (cur === epoch) setFormError(t("writing.saveFailed"))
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
    toolbar: "polish-toolbar",
    toolbarIn: "polish-toolbar-in",
    filters: "polish-filters",
    filterBtn: "polish-filter-btn",
    filterCount: "polish-filter-count",
    search: "polish-search",
    searchClear: "polish-search-clear",
    addBtn: "polish-add-btn",
  },
  prompt: {
    toolbar: "prompt-toolbar",
    toolbarIn: "prompt-toolbar-in",
    filters: "prompt-filters",
    filterBtn: "prompt-filter-btn",
    filterCount: "prompt-filter-count",
    search: "prompt-search",
    searchClear: "prompt-search-clear",
    addBtn: "prompt-add-btn",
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
        <div class={cls().filters} role="group" aria-label={props.filterGroupLabel}>
          <For each={props.filters}>
            {(f) => (
              <Button
                class={cls().filterBtn}
                aria-label={props.variant === "prompt" ? undefined : props.filterLabel(f)}
                aria-pressed={props.filter === f ? "true" : "false"}
                onClick={() => (blurField(), props.onFilter(f))}
              >
                <span>{props.filterLabel(f)}</span>
                <span class={[cls().filterCount, "mono"]}>{props.counts[f]}</span>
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
              class={["icon", "sm", cls().searchClear]}
              aria-label={t("prompts.clearSearch")}
              onClick={() => props.onQuery("")}
            >
              <Close aria-hidden="true" />
            </Button>
          </Show>
        </label>

        <div class="polish-toolbar-actions hrow-inline">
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
  <section class="wpanel vstack vfill polish-panel" role="tabpanel" aria-label={props.label}>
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

    <div class="polish-body vfill scroller">
      <div class="polish-body-in vstack">
        <Show when={props.notice}>
          {(n) => (
            <p
              class={{ tag: true, warn: n().error, wrap: !n().error, "polish-notice": true }}
              role={n().error ? "alert" : "status"}
            >
              {n().text}
            </p>
          )}
        </Show>

        <Show
          when={props.hasAny}
          fallback={
            <div class="polish-empty hrow vstack">
              <p>{props.emptyText}</p>
            </div>
          }
        >
          <Show
            when={props.totalShown > 0}
            fallback={<p class="polish-no-match">{props.noMatchText ?? t("prompts.noMatch")}</p>}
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
    <div class="polish-section">
      <Show when={props.head}>
        <div class="polish-section-head">
          <span>{props.head}</span>
          <span class="mono">{props.count}</span>
        </div>
      </Show>
      <div class={props.listClass ?? "polish-list"}>{props.children}</div>
    </div>
  </Show>
)
