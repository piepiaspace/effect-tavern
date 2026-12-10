import { Button } from "@ui-sdk/solid/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import type { StageNotebook } from "@effect-tavern/runtime/src/journal.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { Caret, Edit } from "./icons.tsx"
import { t } from "./i18n.ts"
import { stories, working } from "./store.ts"
import { notify } from "./toast.ts"
import type { TurnDetail } from "@effect-tavern/runtime/src/projection.ts"
import { AsyncView } from "./async-view.tsx"
import { saveNotebook } from "./story-wire.ts"
import { fetchDetail } from "./wire.ts"

const fields = ["nextDirection", "beats", "offscreen"] as const
const entries = (text: string, original?: readonly string[]) =>
  original?.join("\n") === text ? original : text.split("\n").filter((line) => line.trim())

export const Notebook = (props: { id: NodeId; detail?: () => TurnDetail }) => {
  const listing = read(stories)
  const target = createMemo(
    () => {
      const story = listing()?.current
      return story == null ? undefined : { story, id: props.id }
    },
    { equals: (a, b) => a?.story === b?.story && a?.id === b?.id },
  )
  return (
    <Show when={target()} keyed>
      {(node) => {
        const [open, setOpen] = createSignal(false)
        return (
          <Collapsible open={open()} onOpenChange={setOpen}>
            <CollapsibleTrigger class="flex w-full items-center gap-1.5 px-2 py-1.5 rounded-base text-footnote text-ink-2 cursor-pointer transition-colors hover:bg-surface-2">
              <Caret aria-hidden="true" />
              {t("notebook.title")}
            </CollapsibleTrigger>
            <CollapsiblePanel class="grid gap-2 pt-2">
              <Show when={open()}>
                <AsyncView>
                  <NodeNotebook {...node} detail={props.detail} />
                </AsyncView>
              </Show>
            </CollapsiblePanel>
          </Collapsible>
        )
      }}
    </Show>
  )
}

const NodeNotebook = (props: { id: NodeId; story: StoryId; detail?: () => TurnDetail }) => {
  const busy = read(working)
  const [draft, setDraft] = createSignal<Record<(typeof fields)[number], string>>()
  const [saving, setSaving] = createSignal(false)
  const detail = createMemo(() => (props.detail ? props.detail() : fetchDetail(props.id)))
  const notebook = () => detail().notebook
  let original: StageNotebook | undefined
  const begin = () => {
    original = notebook()
    setDraft({
      nextDirection: original?.nextDirection ?? "",
      beats: original?.beats?.join("\n") ?? "",
      offscreen: original?.offscreen?.join("\n") ?? "",
    })
  }
  const save = async () => {
    const form = draft()
    if (!form || saving()) return
    const beats = entries(form.beats, original?.beats)
    const offscreen = entries(form.offscreen, original?.offscreen)
    const notebook: StageNotebook = {
      ...(form.nextDirection.trim() && { nextDirection: form.nextDirection }),
      ...(beats.length && { beats }),
      ...(offscreen.length && { offscreen }),
    }
    setSaving(true)
    try {
      await saveNotebook(props.story, props.id, notebook)
      setDraft(undefined)
    } catch {
      notify.error(t("common.saveFailed"))
    } finally {
      setSaving(false)
    }
  }
  return (
    <Show
      when={draft()}
      fallback={
        <>
          <For each={fields}>
            {(field) => (
              <Show when={notebook()?.[field]}>
                {(value) => (
                  <div class="grid gap-1">
                    <span class="text-caption text-ink-2">{t(`notebook.${field}`)}</span>
                    <div class="whitespace-pre-wrap wrap-anywhere">
                      {typeof value() === "string" ? value() : (value() as readonly string[]).join("\n")}
                    </div>
                  </div>
                )}
              </Show>
            )}
          </For>
          <Button class="btn sm justify-self-start" disabled={busy()} onClick={begin}>
            <Edit aria-hidden="true" />
            {t("notebook.edit")}
          </Button>
        </>
      }
    >
      {(form) => (
        <>
          <For each={fields}>
            {(field) => (
              <label class="grid gap-1 text-footnote text-ink-2">
                {t(`notebook.${field}`)}
                <textarea
                  class="field"
                  rows={2}
                  value={form()[field]}
                  disabled={saving()}
                  onInput={(e) => setDraft({ ...form(), [field]: e.currentTarget.value })}
                />
              </label>
            )}
          </For>
          <div class="flex gap-2">
            <Button class="btn sm" disabled={saving() || busy()} onClick={() => void save()}>
              {t("common.save")}
            </Button>
            <Button class="btn sm" disabled={saving()} onClick={() => setDraft(undefined)}>
              {t("common.cancel")}
            </Button>
          </div>
        </>
      )}
    </Show>
  )
}
