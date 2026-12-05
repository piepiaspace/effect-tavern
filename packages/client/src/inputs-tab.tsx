import type { Format, Snippet } from "@effect-tavern/runtime/src/fragment.ts"
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { RenamedItem } from "@effect-tavern/runtime/src/pack-assets.ts"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { blurField, dialogHandle, Modal, type Option, Segment } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Close, Clue, Plus } from "./icons.tsx"
import { caretOf, draftOfFormat, draftOfSnippet, emptyDraft, formatOf, snippetOf, type InsertDraft } from "./inserts.ts"
import type { Save } from "./layer-tabs.tsx"
import { ItemTransferActions, TabTransferMenu } from "./pack-transfer.tsx"

type InputFilter = "all" | "format" | "snippets"
const FILTERS: readonly InputFilter[] = ["all", "format", "snippets"]

const placed = <T extends { id: string }>(list: readonly T[], next: T, isNew: boolean): T[] =>
  isNew ? [next, ...list] : list.map((item) => (item.id === next.id ? next : item))

interface InputEditing {
  snippet: boolean
  isNew: boolean
  draft: InsertDraft
}

export const InputsTab = (props: {
  pack: Layer
  packs?: readonly Layer[]
  onSave: Save
  onTransferred?: (id: string, renamed: readonly RenamedItem[]) => void
}) => {
  const packId = createMemo(() => props.pack.id)
  const keys = (): readonly Format[] => props.pack.format ?? []
  const snips = (): readonly Snippet[] => props.pack.snippets ?? []

  const [filter, setFilter] = createSignal<InputFilter>("all")
  const [query, setQuery] = createSignal("")
  const [notice, setNotice] = createSignal<{ text: string; error?: boolean } | null>(null)
  const [editing, setEditing] = createSignal<InputEditing | null>(null)
  const [formError, setFormError] = createSignal<string | null>(null)
  const [saving, setSaving] = createSignal(false)
  const dlg = dialogHandle()

  let editorEpoch = 0
  let prevPackId: string | undefined
  createEffect(packId, (id) => {
    if (prevPackId === undefined) {
      prevPackId = id
      return
    }
    if (id === prevPackId) return
    prevPackId = id
    editorEpoch++
    dlg.close()
    setEditing(null)
    setFormError(null)
    setNotice(null)
    setSaving(false)
  })

  const setKeys = (edit: (list: readonly Format[]) => readonly Format[]) =>
    props.onSave((p) => {
      const next = edit(p.format ?? [])
      const { format: _, ...rest } = p
      return next.length ? { ...rest, format: [...next] } : rest
    })

  const setSnips = (edit: (list: readonly Snippet[]) => readonly Snippet[]) =>
    props.onSave((p) => {
      const next = edit(p.snippets ?? [])
      const { snippets: _, ...rest } = p
      return next.length ? { ...rest, snippets: [...next] } : rest
    })

  const openEditor = (next: InputEditing) => {
    editorEpoch++
    blurField()
    setNotice(null)
    setFormError(null)
    setSaving(false)
    setEditing(next)
    void dlg.open()
  }

  const openNew = () => {
    const snippet = filter() !== "format"
    openEditor({ snippet, isNew: true, draft: emptyDraft(snippet) })
  }

  const patch = (f: Partial<InsertDraft>) => {
    setFormError(null)
    setEditing((e) => (e ? { ...e, draft: { ...e.draft, ...f } } : e))
  }

  const switchNewKind = (kind: "format" | "snippets") => {
    const cur = editing()
    if (!cur || !cur.isNew) return
    const snippet = kind === "snippets"
    if (cur.snippet === snippet) return
    setFormError(null)
    setEditing({ snippet, isNew: true, draft: emptyDraft(snippet) })
  }

  const made = () => {
    const e = editing()
    return e ? (e.snippet ? snippetOf(e.draft) : formatOf(e.draft)) : undefined
  }

  const persistDraft = async (): Promise<boolean> => {
    const e = editing()
    const v = made()
    if (!e || !v) return false
    if (e.snippet) await setSnips((list) => placed(list, v as Snippet, e.isNew))
    else await setKeys((list) => placed(list, v as Format, e.isNew))
    return true
  }

  const saveEditor = async () => {
    const e = editing()
    const v = made()
    if (!e || !v || saving()) return
    const epoch = editorEpoch
    setFormError(null)
    setSaving(true)
    try {
      await persistDraft()
      if (epoch === editorEpoch) {
        if ((filter() === "format" && e.snippet) || (filter() === "snippets" && !e.snippet)) setFilter("all")
        if (query().trim()) setQuery("")
        dlg.close()
      }
    } catch {
      if (epoch === editorEpoch) setFormError(t("writing.saveFailed"))
    } finally {
      if (epoch === editorEpoch) setSaving(false)
    }
  }

  const removeEditing = async () => {
    const e = editing()
    if (!e || e.isNew || saving()) return
    const epoch = editorEpoch
    setFormError(null)
    setSaving(true)
    try {
      if (e.snippet) await setSnips((list) => list.filter((item) => item.id !== e.draft.id))
      else await setKeys((list) => list.filter((item) => item.id !== e.draft.id))
      if (epoch === editorEpoch) dlg.close()
    } catch {
      if (epoch === editorEpoch) setFormError(t("writing.saveFailed"))
    } finally {
      if (epoch === editorEpoch) setSaving(false)
    }
  }

  const counts = createMemo(() => ({
    all: keys().length + snips().length,
    format: keys().length,
    snippets: snips().length,
  }))

  const shownKeys = createMemo(() => {
    if (filter() === "snippets") return []
    const needle = query().trim().toLowerCase()
    if (!needle) return keys()
    return keys().filter((k) => k.label.toLowerCase().includes(needle) || caretOf(k).toLowerCase().includes(needle))
  })

  const shownSnips = createMemo(() => {
    if (filter() === "format") return []
    const needle = query().trim().toLowerCase()
    if (!needle) return snips()
    return snips().filter((s) => s.name.toLowerCase().includes(needle) || caretOf(s).toLowerCase().includes(needle))
  })

  const hasAny = () => keys().length > 0 || snips().length > 0
  const totalShown = () => shownKeys().length + shownSnips().length

  const filterLabel = (f: InputFilter) =>
    f === "all" ? t("polish.filterAll") : f === "format" ? t("composer.formatKeys") : t("writing.snippets")

  const kindOptions = (): readonly Option<"format" | "snippets">[] => [
    { value: "format", label: t("composer.formatKeys") },
    { value: "snippets", label: t("writing.snippets") },
  ]

  const channelOptions = (): readonly Option<"story" | "note">[] => [
    { value: "story", label: t("writing.inStory") },
    { value: "note", label: t("composer.noteTag") },
  ]

  const caretOptions = (): readonly Option<"middle" | "end">[] => [
    { value: "middle", label: t("writing.caretMiddle") },
    { value: "end", label: t("writing.caretEnd") },
  ]

  return (
    <section class="wpanel polish-panel" role="tabpanel" aria-label={t("writing.tabInputs")}>
      <search class="polish-toolbar">
        <div class="polish-toolbar-in">
          <div class="polish-filters" role="group" aria-label={t("polish.filterLabel")}>
            <For each={FILTERS}>
              {(f) => (
                <Button
                  class="polish-filter-btn"
                  aria-label={filterLabel(f)}
                  aria-pressed={filter() === f ? "true" : "false"}
                  onClick={() => (blurField(), setFilter(f))}
                >
                  <span>{filterLabel(f)}</span>
                  <span class="polish-filter-count mono">{counts()[f]}</span>
                </Button>
              )}
            </For>
          </div>

          <label class="polish-search">
            <Clue aria-hidden="true" />
            <Input
              type="search"
              enterkeyhint="search"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              placeholder={t("writing.searchEntries")}
              aria-label={t("writing.searchEntries")}
              value={query()}
              onValueChange={(v) => setQuery(v)}
              onKeyDown={(e) => {
                if (e.isComposing || e.keyCode === 229) return
                if (e.key !== "Escape") return
                e.preventDefault()
                setQuery("")
                e.currentTarget.blur()
              }}
            />
            <Show when={query().length > 0}>
              <Button
                class="icon sm polish-search-clear"
                aria-label={t("prompts.clearSearch")}
                onClick={() => setQuery("")}
              >
                <Close aria-hidden="true" />
              </Button>
            </Show>
          </label>

          <div class="polish-toolbar-actions">
            <Button class="btn polish-add-btn" onClick={openNew}>
              <Plus aria-hidden="true" />
              <span>{t("polish.add")}</span>
            </Button>
            <TabTransferMenu
              pack={props.pack}
              sections={["format", "snippets"]}
              canExport={hasAny()}
              fileTag="inputs"
              onImported={(id, renamed) => props.onTransferred?.(id, renamed)}
              onNotice={(n) => setNotice(n)}
            />
          </div>
        </div>
      </search>

      <div class="polish-body scroller">
        <div class="polish-body-in">
          <Show when={notice()}>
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
            when={hasAny()}
            fallback={
              <div class="polish-empty">
                <p>{t("prompts.empty")}</p>
              </div>
            }
          >
            <Show when={totalShown() > 0} fallback={<p class="polish-no-match">{t("prompts.noMatch")}</p>}>
              <Show when={shownKeys().length > 0}>
                <div class="polish-section">
                  <Show when={filter() === "all" && shownSnips().length > 0}>
                    <div class="polish-section-head">
                      <span>{t("composer.formatKeys")}</span>
                      <span class="mono">{shownKeys().length}</span>
                    </div>
                  </Show>
                  <div class="polish-list">
                    <For each={shownKeys()} keyed={(k) => k.id}>
                      {(k) => (
                        <Button
                          class="polish-row"
                          aria-label={k().label}
                          data-pack-item={k().id}
                          onClick={() => openEditor({ snippet: false, isNew: false, draft: draftOfFormat(k()) })}
                        >
                          <span class="polish-row-primary">{k().label}</span>
                          <span class="polish-row-note mono">{caretOf(k()) || "—"}</span>
                          <span class="polish-row-meta">
                            <span class="polish-meta-tag">
                              {k().after !== undefined ? t("writing.caretMiddle") : t("writing.caretEnd")}
                            </span>
                          </span>
                        </Button>
                      )}
                    </For>
                  </div>
                </div>
              </Show>

              <Show when={shownSnips().length > 0}>
                <div class="polish-section">
                  <Show when={filter() === "all" && shownKeys().length > 0}>
                    <div class="polish-section-head">
                      <span>{t("writing.snippets")}</span>
                      <span class="mono">{shownSnips().length}</span>
                    </div>
                  </Show>
                  <div class="polish-list">
                    <For each={shownSnips()} keyed={(s) => s.id}>
                      {(s) => (
                        <Button
                          class="polish-row"
                          aria-label={s().name}
                          data-pack-item={s().id}
                          onClick={() => openEditor({ snippet: true, isNew: false, draft: draftOfSnippet(s()) })}
                        >
                          <span class="polish-row-primary">{s().name}</span>
                          <span class="polish-row-note mono">{caretOf(s()) || "—"}</span>
                          <span class="polish-row-meta">
                            <span class="polish-meta-tag">
                              {s().note ? t("composer.noteTag") : t("writing.inStory")}
                            </span>
                          </span>
                        </Button>
                      )}
                    </For>
                  </div>
                </div>
              </Show>
            </Show>
          </Show>
        </div>
      </div>

      <Modal
        title={
          editing()?.isNew
            ? editing()?.snippet
              ? t("writing.newSnippet")
              : t("writing.newKey")
            : editing()?.snippet
              ? t("writing.editSnippet")
              : t("writing.editKey")
        }
        narrow
        controller={dlg}
        onClose={() => {
          editorEpoch++
          setEditing(null)
          setFormError(null)
          setSaving(false)
        }}
        extra={
          <Show when={editing() && !editing()!.isNew ? editing()! : undefined}>
            {(e) => (
              <ItemTransferActions
                pack={props.pack}
                packs={props.packs ?? []}
                section={e().snippet ? "snippets" : "format"}
                itemId={e().draft.id}
                itemName={e().draft.label}
                beforeTransfer={persistDraft}
                onCopied={(_, renamed) => props.onTransferred?.(props.pack.id, renamed)}
                onMoved={(_, renamed) => {
                  editorEpoch++
                  dlg.close()
                  props.onTransferred?.(props.pack.id, renamed)
                }}
                onError={(msg) => setFormError(msg)}
              />
            )}
          </Show>
        }
      >
        <Show when={editing()}>
          {(e) => (
            <form
              class="polish-modal-form"
              novalidate
              onSubmit={(ev) => {
                ev.preventDefault()
                void saveEditor()
              }}
            >
              <div class="modal-body">
                <Show when={e().isNew}>
                  <div class="mfield">
                    <span>{t("polish.ruleType")}</span>
                    <Segment
                      label={t("polish.ruleType")}
                      value={e().snippet ? "snippets" : "format"}
                      options={kindOptions()}
                      onPick={switchNewKind}
                    />
                  </div>
                </Show>
                <div class="mfield">
                  <label for="input-label">{e().snippet ? t("writing.name") : t("writing.displayName")}</label>
                  <Input
                    id="input-label"
                    class="field"
                    type="text"
                    required
                    enterkeyhint="next"
                    placeholder={e().snippet ? t("writing.menuName") : undefined}
                    value={e().draft.label}
                    onValueChange={(label) => patch({ label })}
                  />
                </div>
                <Show when={e().snippet}>
                  <div class="mfield">
                    <span>{t("writing.channelLabel")}</span>
                    <Segment
                      label={t("writing.channelLabel")}
                      value={e().draft.note ? "note" : "story"}
                      options={channelOptions()}
                      onPick={(v) => patch({ note: v === "note" })}
                    />
                  </div>
                </Show>
                <div class="mfield">
                  <span>{t("writing.caret")}</span>
                  <Segment
                    label={t("writing.caretLabel")}
                    value={e().draft.between ? "middle" : "end"}
                    options={caretOptions()}
                    onPick={(v) => patch({ between: v === "middle" })}
                  />
                </div>
                <div class="mpair">
                  <div class="mfield">
                    <label for="input-before">
                      {e().draft.between ? t("writing.beforeCaret") : t("writing.insertText")}
                    </label>
                    <Input
                      id="input-before"
                      class="field mono"
                      type="text"
                      autocapitalize="none"
                      autocorrect="off"
                      spellcheck="false"
                      enterkeyhint={e().draft.between ? "next" : "done"}
                      placeholder={e().draft.between ? t("writing.exampleOpenQuote") : t("writing.exampleEllipsis")}
                      value={e().draft.text}
                      onValueChange={(text) => patch({ text })}
                    />
                  </div>
                  <Show when={e().draft.between}>
                    <div class="mfield">
                      <label for="input-after">{t("writing.afterCaret")}</label>
                      <Input
                        id="input-after"
                        class="field mono"
                        type="text"
                        autocapitalize="none"
                        autocorrect="off"
                        spellcheck="false"
                        enterkeyhint="done"
                        placeholder={t("writing.exampleCloseQuote")}
                        value={e().draft.after}
                        onValueChange={(after) => patch({ after })}
                      />
                    </div>
                  </Show>
                </div>
                <Show when={formError()}>
                  {(msg) => (
                    <p class="tag warn polish-form-error" role="alert">
                      {msg()}
                    </p>
                  )}
                </Show>
              </div>
              <div class="modal-foot">
                <Show when={!e().isNew}>
                  <Button class="btn sm ghost danger" disabled={saving()} onClick={() => void removeEditing()}>
                    {t("common.delete")}
                  </Button>
                </Show>
                <span class="spacer" />
                <Button class="btn sm ghost" disabled={saving()} onClick={() => dlg.close()}>
                  {t("common.cancel")}
                </Button>
                <Button type="submit" class="btn sm primary" disabled={saving() || !made()}>
                  {t("common.save")}
                </Button>
              </div>
            </form>
          )}
        </Show>
      </Modal>
    </section>
  )
}
