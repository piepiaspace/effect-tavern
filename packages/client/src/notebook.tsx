import { Button } from "@ui-sdk/solid/button"
import type { StageNotebook } from "@effect-tavern/runtime/src/journal.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js"
import { autosize } from "./autosize.ts"
import { read } from "./bridge.ts"
import { dialogHandle, Modal } from "./controls.tsx"
import { Edit } from "./icons.tsx"
import { t } from "./i18n.ts"
import { Marked } from "./request-view.tsx"
import { card, stories, working } from "./store.ts"
import { notify } from "./toast.ts"
import { AsyncView } from "./async-view.tsx"
import { saveNotebook } from "./story-wire.ts"
import { fetchDetail } from "./wire.ts"

export const NOTEBOOK_FIELDS = ["nextDirection", "beats", "offscreen"] as const
export type NotebookField = (typeof NOTEBOOK_FIELDS)[number]
type NotebookDraft = Record<NotebookField, string>

const entries = (text: string, original?: readonly string[]) =>
  original?.join("\n") === text ? original : text.split("\n").filter((line) => line.trim())

export const hasNotebook = (nb?: StageNotebook): boolean =>
  !!(nb?.nextDirection?.trim() || nb?.beats?.length || nb?.offscreen?.length)

export const notebookSummary = (nb?: StageNotebook): string =>
  nb?.nextDirection?.trim() || nb?.beats?.[0] || nb?.offscreen?.[0] || ""

const fieldText = (nb: StageNotebook | undefined, field: NotebookField): string => {
  const v = nb?.[field]
  if (typeof v === "string") return v
  return Array.isArray(v) ? v.join("\n") : ""
}

/** Shared full-modal draft/save controller for Inspector and Timeline notebook editing. */
export const createNotebookEditor = (source: {
  story: () => StoryId | undefined
  id: () => NodeId
  notebook: () => StageNotebook | undefined
}) => {
  const controller = dialogHandle()
  const [draft, setDraft] = createSignal<NotebookDraft>()
  const [saving, setSaving] = createSignal(false)
  const [focusField, setFocusField] = createSignal<NotebookField>("nextDirection")
  let original: StageNotebook | undefined
  let editingTarget: { story: StoryId; id: NodeId } | undefined

  const drop = () => {
    if (!editingTarget) return
    editingTarget = undefined
    setDraft(undefined)
    controller.close()
  }

  const open = (field: NotebookField = "nextDirection") => {
    const story = source.story()
    if (story === undefined) return
    const nb = source.notebook()
    original = nb
    editingTarget = { story, id: source.id() }
    setFocusField(field)
    setDraft({
      nextDirection: nb?.nextDirection ?? "",
      beats: nb?.beats?.join("\n") ?? "",
      offscreen: nb?.offscreen?.join("\n") ?? "",
    })
    void controller.open()
  }

  // Switching story or node drops any open editor so a delayed edit never lands on another node.
  createEffect(
    () => [source.story(), source.id()] as const,
    ([story, id]) => {
      if (editingTarget && (editingTarget.story !== story || editingTarget.id !== id)) drop()
    },
  )

  const setField = (field: NotebookField, value: string) => setDraft((d) => d && { ...d, [field]: value })

  const save = async () => {
    const form = draft()
    const target = editingTarget
    if (!form || !target || saving()) return
    const beats = entries(form.beats, original?.beats)
    const offscreen = entries(form.offscreen, original?.offscreen)
    const next: StageNotebook = {
      ...(form.nextDirection.trim() && { nextDirection: form.nextDirection }),
      ...(beats.length && { beats }),
      ...(offscreen.length && { offscreen }),
    }
    setSaving(true)
    try {
      await saveNotebook(target.story, target.id, next)
      if (editingTarget === target) drop()
    } catch {
      notify.error(t("common.saveFailed"))
    } finally {
      setSaving(false)
    }
  }

  return { controller, draft, saving, focusField, open, drop, save, setField }
}

export type NotebookEditorState = ReturnType<typeof createNotebookEditor>

/** Full-screen modal editor for StageNotebook, matching the Prompts long-text editing canvas. */
export const NotebookEditorModal = (props: { editor: NotebookEditorState }) => {
  const busy = read(working)
  return (
    <Modal full title={t("notebook.edit")} controller={props.editor.controller} onClose={props.editor.drop}>
      <Show when={props.editor.draft()}>
        {(form) => (
          <>
            <div class="modal-body">
              <For each={NOTEBOOK_FIELDS}>
                {(field) => (
                  <label class="grid gap-1.5 text-footnote font-medium text-ink-2">
                    <span>{t(`notebook.${field}`)}</span>
                    <textarea
                      ref={(el) => {
                        autosize(() => form()[field])(el)
                        if (untrack(props.editor.focusField) === field) queueMicrotask(() => el.focus())
                      }}
                      class="field min-h-28"
                      rows={4}
                      aria-label={t(`notebook.${field}`)}
                      value={form()[field]}
                      disabled={props.editor.saving()}
                      onInput={(e) => props.editor.setField(field, e.currentTarget.value)}
                    />
                  </label>
                )}
              </For>
            </div>
            <div class="modal-foot">
              <Button
                class="btn ghost"
                disabled={props.editor.saving()}
                onClick={() => props.editor.controller.close()}
              >
                {t("common.cancel")}
              </Button>
              <Button
                class="btn primary"
                disabled={props.editor.saving() || busy()}
                onClick={() => void props.editor.save()}
              >
                {t("common.save")}
              </Button>
            </div>
          </>
        )}
      </Show>
    </Modal>
  )
}

/** Card list view for Inspector's StageNotebook: each field is a crisp summary card opening the full modal editor. */
export const NotebookCards = (props: {
  notebook: StageNotebook | undefined
  q: string
  disabled?: boolean
  onEdit: (field: NotebookField) => void
}) => (
  <div class="flex flex-col gap-2">
    <For each={NOTEBOOK_FIELDS}>
      {(field) => {
        const text = () => fieldText(props.notebook, field)
        const preview = () => text().replace(/\s+/g, " ").trim()
        const chars = () => text().trim().length
        return (
          <button
            type="button"
            disabled={props.disabled}
            class="flex items-center gap-4 w-full px-4 py-3 rounded-card bg-surface-2 shadow-1 text-left transition-colors hover:enabled:bg-surface-3 active:enabled:bg-surface-3 disabled:opacity-60"
            onClick={() => props.onEdit(field)}
          >
            <span class="flex flex-col flex-1 min-w-0 gap-1">
              <span class="text-body font-[550] leading-tight text-ink">{t(`notebook.${field}`)}</span>
              <Show
                when={preview()}
                fallback={<span class="text-footnote text-ink-3 leading-body">{t("readings.none")}</span>}
              >
                {(line) => (
                  <span class="truncate text-footnote text-ink-3 leading-body">
                    <Marked text={line()} q={props.q} />
                  </span>
                )}
              </Show>
            </span>
            <Show when={chars() > 0}>
              <span class="flex-none text-caption text-ink-3 tabular-nums whitespace-nowrap">
                {t("common.chars", { n: chars() })}
              </span>
            </Show>
          </button>
        )
      }}
    </For>
  </div>
)

const NotebookEditAction = (props: {
  story: StoryId
  id: NodeId
  notebook: () => StageNotebook | undefined
  label: string
  class: string
}) => {
  const busy = read(working)
  const editor = createNotebookEditor({
    story: () => props.story,
    id: () => props.id,
    notebook: () => props.notebook(),
  })

  return (
    <>
      <Button class={props.class} disabled={busy()} onClick={() => editor.open()}>
        <Edit aria-hidden="true" />
        {props.label}
      </Button>
      <NotebookEditorModal editor={editor} />
    </>
  )
}

/** Compact read-only notebook block for Timeline node detail, drilling down into NotebookEditAction's modal. */
export const Notebook = (props: { id: NodeId }) => {
  const listing = read(stories)
  const view = read(card)
  const target = createMemo(
    () => {
      const story = listing()?.current
      return story == null ? undefined : { story, id: props.id }
    },
    { equals: (a, b) => a?.story === b?.story && a?.id === b?.id },
  )
  return (
    <Show when={target()} keyed>
      {(node) => (
        <AsyncView>
          <TimelineNotebook {...node} hasDirector={!!view()?.director} />
        </AsyncView>
      )}
    </Show>
  )
}

const TimelineNotebook = (props: { id: NodeId; story: StoryId; hasDirector: boolean }) => {
  const detail = createMemo(() => fetchDetail(props.id))
  const notebook = () => detail().notebook
  const visible = () => hasNotebook(notebook()) || props.hasDirector
  return (
    <Show when={visible()}>
      <section class="grid gap-2 p-3 rounded-card bg-surface-2 shadow-1" aria-label={t("notebook.title")}>
        <div class="flex items-center justify-between gap-2">
          <span class="text-footnote font-semibold text-ink-2">{t("notebook.title")}</span>
          <NotebookEditAction
            story={props.story}
            id={props.id}
            notebook={notebook}
            label={t("common.edit")}
            class="btn xs ghost"
          />
        </div>
        <Show when={hasNotebook(notebook())}>
          <div class="grid gap-2">
            <For each={NOTEBOOK_FIELDS}>
              {(field) => (
                <Show when={notebook()?.[field]}>
                  {(value) => (
                    <div class="grid gap-0.5">
                      <span class="text-caption text-ink-3">{t(`notebook.${field}`)}</span>
                      <div class="text-footnote whitespace-pre-wrap wrap-anywhere">
                        {typeof value() === "string" ? value() : (value() as readonly string[]).join("\n")}
                      </div>
                    </div>
                  )}
                </Show>
              )}
            </For>
          </div>
        </Show>
      </section>
    </Show>
  )
}
