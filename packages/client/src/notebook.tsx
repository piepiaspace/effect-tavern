import { Button } from "@ui-sdk/solid/button"
import type { StageNotebook } from "@effect-tavern/runtime/src/journal.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { dialogHandle, Modal } from "./controls.tsx"
import { Edit } from "./icons.tsx"
import { t } from "./i18n.ts"
import { card, stories, working } from "./store.ts"
import { notify } from "./toast.ts"
import { AsyncView } from "./async-view.tsx"
import { saveNotebook } from "./story-wire.ts"
import { fetchDetail } from "./wire.ts"

export const NOTEBOOK_FIELDS = ["nextDirection", "beats", "offscreen"] as const
type NotebookField = (typeof NOTEBOOK_FIELDS)[number]

const entries = (text: string, original?: readonly string[]) =>
  original?.join("\n") === text ? original : text.split("\n").filter((line) => line.trim())

export const hasNotebook = (nb?: StageNotebook): boolean =>
  !!(nb?.nextDirection?.trim() || nb?.beats?.length || nb?.offscreen?.length)

export const notebookSummary = (nb?: StageNotebook): string =>
  nb?.nextDirection?.trim() || nb?.beats?.[0] || nb?.offscreen?.[0] || ""

export const NotebookEditAction = (props: {
  story: StoryId
  id: NodeId
  notebook: () => StageNotebook | undefined
  label: string
  class: string
}) => {
  const busy = read(working)
  const editor = dialogHandle()
  const [draft, setDraft] = createSignal<Record<NotebookField, string>>()
  const [saving, setSaving] = createSignal(false)
  let original: StageNotebook | undefined
  let editingTarget: { story: StoryId; id: NodeId } | undefined

  const begin = () => {
    const nb = props.notebook()
    original = nb
    editingTarget = { story: props.story, id: props.id }
    setDraft({
      nextDirection: nb?.nextDirection ?? "",
      beats: nb?.beats?.join("\n") ?? "",
      offscreen: nb?.offscreen?.join("\n") ?? "",
    })
    void editor.open()
  }

  // Switching story or node drops any open editor so a delayed edit never lands on another node.
  createEffect(
    () => [props.story, props.id] as const,
    ([story, id]) => {
      if (editingTarget && (editingTarget.story !== story || editingTarget.id !== id)) {
        editingTarget = undefined
        setDraft(undefined)
        editor.close()
      }
    },
  )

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
      if (editingTarget === target) {
        editingTarget = undefined
        setDraft(undefined)
        editor.close()
      }
    } catch {
      notify.error(t("common.saveFailed"))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <Button class={props.class} disabled={busy()} onClick={begin}>
        <Edit aria-hidden="true" />
        {props.label}
      </Button>
      <Modal
        title={t("notebook.edit")}
        controller={editor}
        onClose={() => {
          editingTarget = undefined
          setDraft(undefined)
        }}
      >
        <Show when={draft()}>
          {(form) => (
            <>
              <div class="drawer-body">
                <For each={NOTEBOOK_FIELDS}>
                  {(field) => (
                    <label class="grid gap-1 text-footnote text-ink-2">
                      <span>{t(`notebook.${field}`)}</span>
                      <textarea
                        class="field min-h-20 py-2"
                        rows={3}
                        aria-label={t(`notebook.${field}`)}
                        value={form()[field]}
                        disabled={saving()}
                        onInput={(e) => setDraft({ ...form(), [field]: e.currentTarget.value })}
                      />
                    </label>
                  )}
                </For>
              </div>
              <div class="modal-foot">
                <Button class="btn ghost" disabled={saving()} onClick={() => editor.close()}>
                  {t("common.cancel")}
                </Button>
                <Button class="btn primary" disabled={saving() || busy()} onClick={() => void save()}>
                  {t("common.save")}
                </Button>
              </div>
            </>
          )}
        </Show>
      </Modal>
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
