import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { PackTransferSection, RenamedItem } from "@effect-tavern/runtime/src/pack-assets.ts"
import { Button } from "@ui-sdk/solid/button"
import type { JSX } from "@solidjs/web"
import { type Accessor, createEffect, createSignal, For, Show } from "solid-js"
import { Code } from "./code.tsx"
import { ask, blurField, DialogFoot, dialogHandle, Field, Modal, SearchField } from "./controls.tsx"
import { type Key, t, type Words } from "./i18n.ts"
import { notify } from "./toast.ts"
import { Plus } from "./icons.tsx"
import { ItemTransferActions } from "./pack-transfer.tsx"

export interface PackNotice extends Words {
  error?: boolean
}

/** What a pack's tab has to say, in full: a write that failed, or what a transfer did. */
export const Notice = (props: { of: PackNotice }) => (
  <p class={props.of.error ? "warn" : "notice"} role={props.of.error ? "alert" : "status"}>
    {props.of.text()}
  </p>
)

export const ROW_CLS = {
  primary: "polish-row-primary min-w-0 truncate text-body font-medium text-ink",
  note: "polish-row-note min-w-0 truncate text-footnote text-ink-3",
  meta: "polish-row-meta flex-none inline-flex items-baseline gap-2 justify-self-end whitespace-nowrap",
  tag: "text-caption text-ink-2 tabular-nums",
} as const

export const PROMPT_CLS = {
  empty: "m-0 py-12 text-center text-ink-3 text-footnote",
  palBox: "prompt-palette-box mb-1 p-1 bg-alpha-1",
  palHead: "prompt-palette-head w-full flex items-center gap-3 min-h-10 py-2 px-3 rounded-card text-ink text-start",
  palTrig:
    "prompt-palette-card-trigger flex-1 min-w-0 flex items-center justify-between gap-3 min-h-10 py-2 text-ink text-start",
  palCard: "prompt-palette-card flex-none p-1 rounded-card bg-surface-2",
  caret: "prompt-palette-caret flex-none w-[14px] h-[14px] text-ink-3",
  secTab: "prompt-sec-tab truncate py-1 rounded-none text-footnote max-w-[12rem]",
  secRail: "prompt-sec-rail flex items-center flex-wrap gap-y-1 gap-x-4 pt-2 pb-1",
  editor:
    "prompt-editor-textarea flex-[1_0_auto] w-full px-0 pt-1 pb-4 border-0 bg-transparent text-ink text-field leading-prose resize-none outline-none overflow-hidden wrap-anywhere",
  canvas: "prompt-modal-canvas scroller flex-1 min-h-0 w-full",
  canvasIn:
    "prompt-modal-canvas-in flex flex-col min-h-full w-full max-w-measure mx-auto pt-3 px-6 pb-[calc(var(--space-5)+var(--safe-bottom))] min-[72rem]:pt-6",
  pop: "prompt-pop flex flex-col gap-3 p-4 origin-top-right",
  popGroup: "prompt-pop-group flex flex-col gap-2",
  popLabel: "text-caption font-semibold text-ink-2",
  scrolledBtn:
    "prompt-scrolled-btn w-full flex items-center gap-2 py-1.5 px-4 min-[72rem]:px-6 rounded-none bg-surface-1 text-start",
  peekDot: "prompt-peek-dot flex-none w-1.5 h-1.5 rounded-pill",
  peekMeta: "prompt-peek-meta flex-none ml-auto text-caption text-ink-3 tabular-nums whitespace-nowrap",
  modalHead:
    "prompt-modal-head flex flex-wrap-reverse items-center flex-none gap-x-2 min-h-12 px-4 min-[72rem]:gap-3 min-[72rem]:px-6",
  titleIn:
    "prompt-title-input w-full px-0 py-1 border-0 bg-transparent text-ink text-title font-semibold leading-tight tracking-[-0.02em] outline-none",
  secTitle:
    "prompt-sec-title-input flex-1 min-w-0 px-0 py-1 border-0 bg-transparent text-ink text-[length:max(var(--text-heading),var(--text-field))] font-[550] leading-tight outline-none",
} as const

/** Shared modal-editor state, pack-switch reset, and async save/delete epoch guard for Pack Workbench tabs. */
export function usePackEditor<T>(packId: () => string, options?: { onReset?: () => void }) {
  const [editing, setEditing] = createSignal<T | null>(null)
  const [formError, setFormError] = createSignal<Words | null>(null)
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

  const beginSave = (fail: Key = "common.saveFailed") => {
    if (saving()) return null
    const cur = epoch
    setFormError(null)
    setSaving(true)
    return async (work: Promise<unknown>): Promise<boolean> => {
      try {
        await work
        return cur === epoch
      } catch {
        if (cur === epoch) notify.error(t(fail))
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

type PackEditor<T> = ReturnType<typeof usePackEditor<T>>

interface PackEditTransfer<T> {
  pack: Layer
  packs?: readonly Layer[]
  when?: (editing: T) => boolean
  section: (editing: T) => PackTransferSection
  itemId: (editing: T) => string
  itemName?: (editing: T) => string
  beforeTransfer?: () => boolean | void | Promise<boolean | void>
  onTransferred?: (id: string, renamed: readonly RenamedItem[]) => void
}

interface PackEditDelete<T> {
  when: (editing: T) => boolean
  name: (editing: T) => string
  onDelete: (editing: T) => void | Promise<void>
}

export const PackEditModal = <T,>(props: {
  editor: PackEditor<T>
  title: string
  narrow?: boolean
  transfer?: PackEditTransfer<T>
  headerExtra?: (editing: Accessor<T>) => JSX.Element
  delete?: PackEditDelete<T>
  saveDisabled?: (editing: T) => boolean
  onSubmit: (editing: T) => void | Promise<unknown>
  children: (editing: Accessor<T>) => JSX.Element
}) => {
  const showTransfer = (e: T) => Boolean(props.transfer && (props.transfer.when ? props.transfer.when(e) : true))
  return (
    <Modal
      title={props.title}
      narrow={props.narrow}
      controller={props.editor.dlg}
      onClose={props.editor.onClose}
      extra={
        props.transfer || props.headerExtra ? (
          <Show when={props.editor.editing()}>
            {(e) => (
              <>
                <Show when={showTransfer(e())}>
                  <ItemTransferActions
                    pack={props.transfer!.pack}
                    packs={props.transfer!.packs ?? []}
                    section={props.transfer!.section(e())}
                    itemId={props.transfer!.itemId(e())}
                    itemName={props.transfer!.itemName?.(e())}
                    beforeTransfer={props.transfer!.beforeTransfer}
                    onCopied={(_, renamed) => {
                      const tr = props.transfer
                      tr?.onTransferred?.(tr.pack.id, renamed)
                    }}
                    onMoved={(_, renamed) => {
                      const tr = props.transfer
                      props.editor.onMoved()
                      tr?.onTransferred?.(tr.pack.id, renamed)
                    }}
                    onError={props.editor.setFormError}
                  />
                </Show>
                {props.headerExtra?.(e)}
              </>
            )}
          </Show>
        ) : undefined
      }
    >
      <Show when={props.editor.editing()}>
        {(e) => (
          <form
            class="polish-modal-form contents"
            novalidate
            onSubmit={(ev) => {
              ev.preventDefault()
              void props.onSubmit(e())
            }}
          >
            <div class="modal-body">
              {props.children(e)}
              <Show when={props.editor.formError()}>
                {(msg) => (
                  <p class="warn" role="alert">
                    {msg().text()}
                  </p>
                )}
              </Show>
            </div>
            <DialogFoot
              held={props.editor.saving()}
              onCancel={() => props.editor.dlg.close()}
              start={
                props.delete ? (
                  <Show when={props.delete.when(e())}>
                    <Button
                      class="btn ghost danger"
                      disabled={props.editor.saving()}
                      onClick={() => {
                        const item = e()
                        const del = props.delete!
                        const run = () => void del.onDelete(item)
                        ask(t("common.confirmDeleteItem", { name: del.name(item) }), run)
                      }}
                    >
                      {t("common.delete")}
                    </Button>
                  </Show>
                ) : undefined
              }
            >
              <Button
                type="submit"
                class="btn primary"
                disabled={props.editor.saving() || Boolean(props.saveDisabled?.(e()))}
              >
                {t("common.save")}
              </Button>
            </DialogFoot>
          </form>
        )}
      </Show>
    </Modal>
  )
}

export const PackToolbar = <F extends string>(props: {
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
  addDisabled?: boolean
  onAdd: () => void
  transfer?: JSX.Element
}) => {
  return (
    <search class="workbench-toolbar flex-none bg-surface-1">
      <div class="workbench-toolbar-in flex flex-wrap items-center">
        <div class="workbench-filters" role="group" aria-label={props.filterGroupLabel}>
          <For each={props.filters}>
            {(f) => (
              <Button
                class="workbench-filter-btn inline-flex items-baseline gap-1 py-1 rounded-none whitespace-nowrap"
                aria-pressed={props.filter === f ? "true" : "false"}
                onClick={() => (blurField(), props.onFilter(f))}
              >
                <span>{props.filterLabel(f)}</span>
                <span class="workbench-filter-count text-caption text-ink-3 tabular-nums">{props.counts[f]}</span>
              </Button>
            )}
          </For>
        </div>

        <SearchField
          class="input-box workbench-search"
          code
          value={props.query}
          onInput={props.onQuery}
          placeholder={props.searchPlaceholder}
          label={props.searchLabel}
        />

        <div class="inline-flex items-center flex-none gap-2 max-[44rem]:ml-auto">
          <Button class="btn flex-none" disabled={props.addDisabled} onClick={props.onAdd}>
            <Plus aria-hidden="true" />
            <span>{t("common.add")}</span>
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
      onAdd={props.onAdd}
      transfer={props.transfer}
    />

    <div class="pack-directory-list scroller flex-1 min-h-0">
      <div class="flex flex-col gap-6">
        <Show when={props.notice}>{(n) => <Notice of={n()} />}</Show>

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

/** The part of an item no field edits, read as the JSON it is under the words an author gives it. */
export const SourceField = (props: { label: string; text: string }) => (
  <Field label={props.label}>
    <Code lang="json" text={props.text} />
  </Field>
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
