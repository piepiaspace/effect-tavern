import { Button } from "@ui-sdk/solid/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import type { StageNotebook } from "@effect-tavern/runtime/src/journal.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { Caret, Edit } from "./icons.tsx"
import { t } from "./i18n.ts"
import { preparing, stories, working } from "./store.ts"
import { notify } from "./toast.ts"
import { readNodeDetail, saveNotebook } from "./story-wire.ts"

const fields = ["nextDirection", "beats", "offscreen"] as const
const entries = (text: string, original?: readonly string[]) =>
  original?.join("\n") === text ? original : text.split("\n").filter((line) => line.trim())

export const Notebook = (props: { id: NodeId }) => {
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
      {(node) => <NodeNotebook {...node} />}
    </Show>
  )
}

const NodeNotebook = (props: { id: NodeId; story: StoryId }) => {
  const busy = read(working)
  const [draft, setDraft] = createSignal<Record<(typeof fields)[number], string>>()
  const [saving, setSaving] = createSignal(false)
  const background = read(preparing)
  const [open, setOpen] = createSignal(false)
  const [notebook, setNotebook] = createSignal<StageNotebook>()
  const [ready, setReady] = createSignal(false)
  let original: StageNotebook | undefined
  let generation = 0
  createEffect(
    () => [open(), background() === props.id, props.id] as const,
    ([opened, , id]) => {
      const version = ++generation
      if (!opened) return
      setReady(false)
      void readNodeDetail(id, props.story)
        .then((snapshot) => {
          if (version !== generation) return
          setNotebook(snapshot.notebook)
          setReady(true)
        })
        .catch(() => {
          if (version === generation) notify.error(t("common.actionFailed"))
        })
    },
  )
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
      generation++
      setNotebook(notebook)
      setReady(true)
      setDraft(undefined)
    } catch {
      notify.error(t("common.saveFailed"))
    } finally {
      setSaving(false)
    }
  }
  return (
    <Collapsible open={open()} onOpenChange={setOpen}>
      <CollapsibleTrigger class="inline-flex items-center gap-1 text-footnote text-ink-2">
        <Caret aria-hidden="true" />
        {t("notebook.title")}
      </CollapsibleTrigger>
      <CollapsiblePanel class="grid gap-2 pt-2">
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
              <Button class="btn sm justify-self-start" disabled={busy() || !ready()} onClick={begin}>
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
      </CollapsiblePanel>
    </Collapsible>
  )
}
