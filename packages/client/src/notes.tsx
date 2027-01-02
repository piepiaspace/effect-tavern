// The branch's notes in the inspector: what is in force at a node, by the first name of their keys. A row opens on the
// note in full, what it replaced, and the turns it was learned from; the player rewrites, adds and archives here, and
// what they write stands over what is kept later on the same node.
import type { NoteMeta } from "@effect-tavern/runtime/src/context-engine/notes.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Accordion, AccordionHeader, AccordionItem, AccordionPanel, AccordionTrigger } from "@ui-sdk/solid/accordion"
import { Button } from "@ui-sdk/solid/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/solid/popover"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { AsyncView } from "./async-view.tsx"
import { read } from "./bridge.ts"
import { ask, DialogFoot, dialogHandle, Field, Modal, TextArea, TextInput } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Archive, Caret, Edit } from "./icons.tsx"
import { PTEXT } from "./inspect-part.tsx"
import { formatTurnRanges, isNoteKey, noteGroups } from "./note-groups.ts"
import { open } from "./pages.ts"
import { Marked } from "./request-view.tsx"
import { keeping as keepingNode } from "./library.ts"
import { log, working } from "./turn-state.ts"
import { keepNotes, saveBeside } from "./story-wire.ts"
import { notify } from "./toast.ts"
import { fetchNote } from "./wire.ts"

export const CARET = "shrink-0 size-4 text-ink-3 transition-transform in-aria-expanded:rotate-180"

/** Branch turn numbers for a note's `turnRefs`, with click-to-jump into the inspector. */
export const TurnRefs = (props: { noteKey: string; turnRefs: readonly NodeId[] }) => {
  const all = read(log)
  const place = (id: NodeId) => {
    let n = 0
    for (let at = all().nodes.get(id); at; at = at.parent === null ? undefined : all().nodes.get(at.parent)) n++
    return n
  }
  const refs = createMemo(() =>
    props.turnRefs
      .map((id) => ({ id, n: place(id) }))
      .filter((r) => r.n > 0)
      .sort((a, b) => a.n - b.n),
  )
  return (
    <>
      <Show when={refs().length === 1 && refs()[0]}>
        {(only) => (
          <Button
            class="btn sm tabular-nums"
            aria-label={t("notes.fromTurn", { key: props.noteKey, n: only().n })}
            onClick={() => open({ inspect: only().id })}
          >
            {t("common.turnN", { n: only().n })}
          </Button>
        )}
      </Show>
      <Show when={refs().length > 1}>
        <Popover>
          <PopoverTrigger class="btn sm tabular-nums" aria-label={t("notes.fromTurns", { key: props.noteKey })}>
            <span>{t("notes.turnsRange", { range: formatTurnRanges(refs().map((r) => r.n)) })}</span>
            <Caret class="size-3 text-ink-3" aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent class="popup-list" sideOffset={4} align="start">
            <PopoverTitle class="sr-only">{t("notes.fromTurns", { key: props.noteKey })}</PopoverTitle>
            <For each={refs()} keyed={(r) => r.id}>
              {(r) => (
                <Button
                  class="item tabular-nums"
                  aria-label={t("notes.fromTurn", { key: props.noteKey, n: r().n })}
                  onClick={() => open({ inspect: r().id })}
                >
                  {t("common.turnN", { n: r().n })}
                </Button>
              )}
            </For>
          </PopoverContent>
        </Popover>
      </Show>
    </>
  )
}

/** Writes a note at `id` in a full-screen modal: `of` rewritten under its own key, or a new one. */
const NoteEditor = (props: {
  story: StoryId
  id: NodeId
  of?: { readonly key: string; readonly summary: string; readonly body: string }
  name: string
  class: string
}) => {
  const busy = read(working)
  const editor = dialogHandle()
  const [draft, setDraft] = createSignal<{ key: string; summary: string; body: string }>()
  const [saving, setSaving] = createSignal(false)
  let editingTarget: { story: StoryId; id: NodeId } | undefined
  const begin = () => {
    editingTarget = { story: props.story, id: props.id }
    setDraft({ key: props.of?.key ?? "", summary: props.of?.summary ?? "", body: props.of?.body ?? "" })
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
  const ready = () => {
    const d = draft()
    return !!d && isNoteKey(d.key) && !!d.summary.trim() && !!d.body.trim()
  }
  const save = async () => {
    const d = draft()
    const target = editingTarget
    if (!d || !target || !ready() || saving()) return
    setSaving(true)
    try {
      await saveBeside(target.story, { kind: "setNote", node: target.id, ...d })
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
  const set = (patch: Partial<NonNullable<ReturnType<typeof draft>>>) => setDraft((d) => d && { ...d, ...patch })
  return (
    <>
      <Button class={props.class} disabled={busy()} aria-label={props.name} onClick={begin}>
        <Show when={props.of} fallback={t("notes.add")}>
          <Edit aria-hidden="true" />
          {t("common.edit")}
        </Show>
      </Button>
      <Modal
        full
        title={props.name}
        controller={editor}
        onClose={() => {
          editingTarget = undefined
          setDraft(undefined)
        }}
      >
        <Show when={draft()}>
          {(form) => (
            <>
              <div class="modal-body">
                <Show when={!props.of}>
                  <Field label={t("notes.key")} for="note-key">
                    <TextInput
                      id="note-key"
                      aria-label={t("notes.key")}
                      maxlength={120}
                      value={form().key}
                      disabled={saving()}
                      onInput={(e) => set({ key: e.currentTarget.value })}
                    />
                  </Field>
                </Show>
                <Field label={t("notes.summary")} for="note-summary">
                  <TextInput
                    id="note-summary"
                    aria-label={t("notes.summary")}
                    maxlength={200}
                    value={form().summary}
                    disabled={saving()}
                    onInput={(e) => set({ summary: e.currentTarget.value })}
                  />
                </Field>
                <Field label={t("notes.body")} for="note-body">
                  <TextArea
                    fit
                    id="note-body"
                    class="min-h-48"
                    rows={8}
                    aria-label={t("notes.body")}
                    value={form().body}
                    disabled={saving()}
                    onInput={(e) => set({ body: e.currentTarget.value })}
                  />
                </Field>
              </div>
              <DialogFoot held={saving()} onCancel={() => editor.close()}>
                <Button class="btn primary" disabled={!ready() || saving() || busy()} onClick={() => void save()}>
                  {t("common.save")}
                </Button>
              </DialogFoot>
            </>
          )}
        </Show>
      </Modal>
    </>
  )
}

/** Starts a dream pass up to `id`, reflecting progress while any dream pass runs. */
export const KeepButton = (props: { story: StoryId; id: NodeId; canKeep: boolean; label: string; class: string }) => {
  const keeping = read(keepingNode)
  const [asked, setAsked] = createSignal(false)
  const keep = async () => {
    const { story, id } = props
    setAsked(true)
    try {
      await keepNotes(story, id)
    } catch {
      notify.error(t("notes.keepFailed"))
    } finally {
      setAsked(false)
    }
  }
  const running = () => asked() || keeping() !== undefined
  return (
    <Button class={props.class} disabled={running() || !props.canKeep} onClick={() => void keep()}>
      {running() ? t("notes.keeping") : props.label}
    </Button>
  )
}

/** The head's actions: keep the notes up to this node now, and write one by hand. */
export const NoteActions = (props: { story: StoryId; id: NodeId; fresh: boolean }) => (
  <span class="ms-auto inline-flex gap-1">
    <NoteEditor story={props.story} id={props.id} name={t("notes.add")} class="btn sm ghost" />
    <KeepButton story={props.story} id={props.id} canKeep={props.fresh} label={t("notes.keep")} class="btn sm" />
  </span>
)

const NoteBody = (props: { story: StoryId; id: NodeId; note: NoteMeta; q: string }) => {
  const busy = read(working)
  const text = createMemo(() => fetchNote(props.id, props.note.key))
  const archive = () => {
    const { story, id } = props
    const { key } = props.note
    ask(
      t("notes.confirmArchive", { key }),
      () => {
        saveBeside(story, { kind: "forgetNote", node: id, key }).catch(() => notify.error(t("common.saveFailed")))
      },
      "notes.archive",
    )
  }
  return (
    <div class="grid gap-3 pt-1 pb-3.5 px-4">
      <p class={PTEXT}>
        <Marked text={text().body} q={props.q} />
      </p>
      <Show when={text().before}>
        {(before) => (
          <Collapsible>
            <CollapsibleTrigger class="btn sm ghost" aria-label={t("notes.beforeOf", { key: props.note.key })}>
              {t("notes.before")}
              <Caret class={CARET} aria-hidden="true" />
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <p class="m-0 pt-2 text-body leading-prose whitespace-pre-wrap text-ink-3">{before()}</p>
            </CollapsiblePanel>
          </Collapsible>
        )}
      </Show>
      <div class="flex flex-wrap items-center gap-1">
        <TurnRefs noteKey={props.note.key} turnRefs={props.note.turnRefs} />
        <span class="ms-auto inline-flex gap-1">
          <NoteEditor
            story={props.story}
            id={props.id}
            of={{ key: props.note.key, summary: props.note.summary, body: text().body }}
            name={t("notes.editNamed", { key: props.note.key })}
            class="btn sm ghost"
          />
          <Button
            class="btn sm ghost"
            disabled={busy()}
            aria-label={t("notes.archiveNamed", { key: props.note.key })}
            onClick={archive}
          >
            <Archive aria-hidden="true" />
            {t("notes.archive")}
          </Button>
        </span>
      </div>
    </div>
  )
}

const RecalledNoteBody = (props: { id: NodeId; noteKey: string; q: string }) => {
  const text = createMemo(() => fetchNote(props.id, props.noteKey))
  return (
    <div class="pt-1 pb-3 px-3">
      <p class={PTEXT}>
        <Marked text={text().body} q={props.q} />
      </p>
    </div>
  )
}

/** Recalled notes injected into a turn's input: clickable branch turn refs and expandable CAS body preview. */
export const RecalledNoteList = (props: {
  id: NodeId
  notes: readonly Pick<NoteMeta, "key" | "summary" | "turnRefs">[]
  q: string
}) => {
  const [opened, setOpened] = createSignal<string[]>([])
  return (
    <Accordion multiple class="flex flex-col gap-1.5" value={opened()} onValueChange={setOpened}>
      <For each={props.notes} keyed={(n) => n.key}>
        {(n) => (
          <AccordionItem value={n().key} class="rounded-base bg-alpha-1 overflow-hidden">
            <div class="flex items-center gap-2 pr-2.5">
              <AccordionHeader class="m-0 flex-1 min-w-0">
                <AccordionTrigger class="w-full flex items-center gap-3 px-3 py-2 text-start" aria-label={n().key}>
                  <span class="flex flex-col flex-1 min-w-0 gap-0.5">
                    <span class="truncate text-footnote font-semibold text-ink">
                      <Marked text={n().key} q={props.q} />
                    </span>
                    <span class="text-footnote font-normal text-ink-2">
                      <Marked text={n().summary} q={props.q} />
                    </span>
                  </span>
                  <Caret class={CARET} aria-hidden="true" />
                </AccordionTrigger>
              </AccordionHeader>
              <Show when={n().turnRefs.length}>
                <span class="shrink-0">
                  <TurnRefs noteKey={n().key} turnRefs={n().turnRefs} />
                </span>
              </Show>
            </div>
            <AccordionPanel>
              <Show when={opened().includes(n().key)}>
                <AsyncView>
                  <RecalledNoteBody id={props.id} noteKey={n().key} q={props.q} />
                </AsyncView>
              </Show>
            </AccordionPanel>
          </AccordionItem>
        )}
      </For>
    </Accordion>
  )
}

export const NoteList = (props: { story: StoryId; id: NodeId; notes: readonly NoteMeta[]; q: string }) => {
  const groups = createMemo(() => noteGroups(props.notes))
  const [opened, setOpened] = createSignal<string[]>([])
  return (
    <Show when={props.notes.length} fallback={<p class="dim">{t("readings.none")}</p>}>
      <Accordion multiple class="grid gap-4" value={opened()} onValueChange={setOpened}>
        <For each={groups()} keyed={(g) => g.name}>
          {(group) => (
            <section class="grid gap-2">
              <Show when={group().name}>
                {(name) => (
                  <h3 class="m-0 px-1 text-footnote font-semibold text-ink-2">
                    <Marked text={name()} q={props.q} />
                  </h3>
                )}
              </Show>
              <For each={group().notes} keyed={(n) => n.note.key}>
                {(row) => (
                  <AccordionItem value={row().note.key} class="rounded-card bg-surface-2 shadow-1 overflow-hidden">
                    <AccordionHeader class="m-0">
                      <AccordionTrigger
                        class="w-full flex items-center gap-4 px-4 py-3 text-start"
                        aria-label={row().note.key}
                      >
                        <span class="flex flex-col flex-1 min-w-0 gap-1">
                          <span class="truncate text-body font-[550] leading-tight text-ink">
                            <Marked text={row().label} q={props.q} />
                          </span>
                          <span class="truncate text-footnote font-normal leading-body text-ink-3">
                            <Marked text={row().note.summary} q={props.q} />
                          </span>
                        </span>
                        <Caret class={CARET} aria-hidden="true" />
                      </AccordionTrigger>
                    </AccordionHeader>
                    <AccordionPanel>
                      <Show when={opened().includes(row().note.key)}>
                        <AsyncView>
                          <NoteBody story={props.story} id={props.id} note={row().note} q={props.q} />
                        </AsyncView>
                      </Show>
                    </AccordionPanel>
                  </AccordionItem>
                )}
              </For>
            </section>
          )}
        </For>
      </Accordion>
    </Show>
  )
}
