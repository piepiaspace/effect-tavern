// The dialogs the library needs, mounted once by the shell and opened from anywhere (#117): a story's rename, the
// delete confirm (one story, or the manager's checked set), the export's two formats, the card's story manager
// (manager.tsx), the persona picker and the tag manager (#133: every word of `Local.tags` with its card count, an
// inline rename and a delete, each one PUT /cards/<id>/local). The sidebar's rows carry none of these (a row only switches the
// story); the manager's cards and the workspace's persona and tag rows call them. Each opener is a module function like
// `openSettings` over its dialog's handle; before the component mounts it does nothing.
import { createMemo, createSignal, flush, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { Listbox, ListboxItem } from "@ui-sdk/solid/listbox"
import { ask, dialogHandle, Prompt, SearchField, TextInput } from "./controls.tsx"
import { Check, Close, Refresh } from "./icons.tsx"
import { Tip } from "./tooltip.tsx"
import { Manager } from "./manager.tsx"
import { dropTag, renameTag, tagCounts, tagsOfLocals, withTags } from "./query.ts"
import { Sheet } from "./sheet.tsx"
import { openSettings } from "./settings-navigation.ts"
import { deleteStories, deleteStory, openStory, reached } from "./pages.ts"
import { registry } from "./atom.ts"
import { card } from "./card-view.ts"
import { locals, personas, stories } from "./library.ts"
import { deleteChats, openChat } from "./chat-pages.ts"
import { chatRows, naming, retitle } from "./chat-rows.ts"
import { change } from "./chat-state.ts"
import type { ChatRow, PersonaChoice, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { choose, play as playAtom } from "./play-choices.ts"
import { personaDisplayName } from "./stories.ts"
import { exportUrl, onDownload, nameStory, putLocalMetadata } from "./wire.ts"
import { notify } from "./toast.tsx"
import { t } from "./i18n.ts"

// the picker's values: a persona's id, or one of two words no id takes (newId ids hold no `:`)
const CARD = ":card"
const NONE = ":none"
const valueOf = (choice: PersonaChoice): string =>
  choice.kind === "persona" ? choice.id : choice.kind === "card" ? CARD : NONE
const choiceOf = (value: string): PersonaChoice | undefined => {
  if (value === CARD) return { kind: "card" }
  if (value === NONE) return { kind: "none" }
  const picked = registry.get(personas).find((p) => p.id === value)
  return picked && { kind: "persona", id: picked.id }
}
/** Two maps of card to words with the same cards, each with the same words in the same order. */
const sameTags = (a: Readonly<Record<string, readonly string[]>>, b: Readonly<Record<string, readonly string[]>>) => {
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => {
      const x = a[k]
      const y = b[k]
      return !!x && !!y && x.length === y.length && x.every((w, i) => w === y[i])
    })
  )
}

const sheetBody = "flex-1 min-h-0 flex flex-col gap-3 pt-1 px-4 pb-[calc(var(--space-4)+var(--safe-bottom))]"
const sheetEmpty =
  "my-1 p-4 rounded-card bg-alpha-1 flex flex-col items-center gap-2 text-center text-ink-3 text-footnote"
const pickerItem =
  "tile group flex-none grid grid-cols-[1fr_auto] gap-y-half gap-x-2 items-center w-full min-h-10 py-2 px-3 text-left"
const pickerName =
  "name min-w-0 truncate font-normal group-data-[selected]:font-medium group-data-[selected]:text-primary"
const pickerCheck =
  "col-start-2 row-start-1 group-has-[.bio]:row-[1/span_2] size-[15px] text-ink invisible group-data-[selected]:visible"
const pickerBio = "bio col-start-1 truncate text-caption text-ink-3"

const manager = dialogHandle()
const picker = dialogHandle()
const rename = dialogHandle()
const exportDialog = dialogHandle()
const tagman = dialogHandle()
// what the rename and the export are about: set by the opener, read by the dialog while it shows
type Row = StoryRow | ChatRow
const [renaming, setRenaming] = createSignal<Row | null>(null)
const [managingChats, setManagingChats] = createSignal(false)
const [exporting, setExporting] = createSignal<Row | null>(null)
/** This card's stories: every one with its star, the search, the cleanup and the exports. */
export const openManager = (kind: Row["kind"] = "story"): void => {
  setManagingChats(kind === "chat")
  void manager.open()
}
/** Who the player is in what is played (play-choices.ts): the card's own persona, one of theirs, or no one. */
export const openPicker = (): void => void picker.open()
export const openRename = (s: Row): void => (setRenaming(s), void rename.open())
/** The one story a trash names, or the manager's checked set; its own list, so a cancel leaves the checks as they were. */
const openDelete = (rows: readonly Row[]): void => {
  if (!rows.length) return
  const title =
    rows[0].kind === "chat"
      ? t("chat.deleteAsk", { n: rows.length })
      : rows.length > 1
        ? t("side.confirmDeleteMany", { n: rows.length })
        : t("side.confirmDeleteOne", { title: rows[0]?.title ?? t("stories.newStory") })
  ask(title, () => {
    const req =
      rows[0].kind === "chat"
        ? deleteChats(rows.map((s) => s.id))
        : rows.length === 1
          ? deleteStory(rows[0].id)
          : deleteStories(rows.map((s) => s.id))
    void req.catch(() => notify.error(t("common.deleteFailed")))
  })
}
export const openExport = (s: Row): void => (setExporting(s), void exportDialog.open())
/** Every word the player files cards under: its count, a rename, a delete. */
export const openTagManager = (): void => void tagman.open()

export const StoryDialogs = (props: { onLeave?: () => void }) => {
  const lib = read(stories)
  const people = read(personas)
  const allLocals = read(locals)
  const view = read(card)
  const play = read(playAtom)
  const picked = () => {
    const now = play()
    return now && valueOf(now.choices.persona)
  }
  // the picker: the search over name and text, the rows it leaves; opened from the workspace's row, closed by a pick
  const [q, setQ] = createSignal("")
  const query = () => q().trim().toLowerCase()
  const named = (word: string) => word.toLowerCase().includes(query())
  const hits = createMemo(() =>
    query() ? people().filter((p) => named(personaDisplayName(p)) || named(p.text)) : people(),
  )
  const ofCard = () => view()?.cardPersonaLabel
  const showCard = () => {
    const label = ofCard()
    return !!label && (named(label) || named(t("play.cardPersona")))
  }
  const showNone = () => named(t("side.noPersona"))
  let pickerBox: HTMLDivElement | undefined
  const topPersonaChoice = (): string | null => {
    if (showCard()) return CARD
    if (showNone()) return NONE
    return hits()[0]?.id ?? null
  }
  /** The settings page's personas: the picker and any open phone drawer close (a page is a leave). */
  const manage = () => {
    picker.close()
    props.onLeave?.()
    openSettings("personas")
  }
  const pick = (value: string) => {
    const persona = value === picked() ? undefined : choiceOf(value)
    if (persona) void choose({ persona })
  }
  // the rename dialog: the confirm's shape with a field; Enter or Save names it, blank clears the name back to
  // "New story", Escape or Cancel keeps it
  let name!: HTMLInputElement
  const commitRename = () => {
    const s = renaming()
    if (!s) return
    const next = name.value.trim()
    if (next !== (s.title ?? ""))
      void (s.kind === "chat" ? change(s.id, { title: next || null }) : nameStory(s.id, next)).catch(() =>
        notify.error(t("common.saveFailed")),
      )
  }
  const beingNamed = read(naming)
  const chats = read(chatRows)
  /** The conversation the dialog can have named again: one with a turn over, not being named already. */
  const nameable = () => {
    const s = renaming()?.kind === "chat" ? chats().find((r) => r.id === renaming()!.id) : undefined
    return s && s.turns > 0 && !s.busy && !beingNamed().has(s.id) ? s : undefined
  }
  const renameAgain = async () => {
    const s = nameable()
    if (!s) return
    const field = name
    const was = field.value
    const title = await retitle(s.id).catch(() => null)
    if (title === null) return notify.error(t("chat.retitleFailed"))
    if (renaming()?.id !== s.id) return
    const typed = field.value === was ? null : field.value // what was typed meanwhile stays
    setRenaming({ ...s, title })
    flush()
    field.value = typed ?? title
    if (typed === null) field.select()
  }
  // the export: the two formats of #75 as links the browser downloads, the server naming the file by the title
  // the manager: this card's stories; a card opens its story and closes the sheet, then the phone's drawer under it
  // once the story can be drawn (as the sidebar's own picks, side.tsx `leaveFor`)
  const openFromManager = async (s: Row) => {
    manager.close()
    if (
      await reached(() => (s.kind === "chat" ? openChat(s.id) : s.id !== lib()?.current ? openStory(s.id) : undefined))
    )
      props.onLeave?.()
  }
  // the tag manager: one fixed order (most cards, then the word); a click on a word edits it in place, Enter or blur
  // renames it on every card, Escape keeps it; × asks before dropping it from every card
  // both are rebuilt whenever any card's row changes (a persona pick, a mount): equal by content, so the chips are
  // redrawn only when a word or a count did change
  const allTags = createMemo(() => tagsOfLocals(allLocals()), { equals: sameTags })
  const counts = createMemo(() => tagCounts(allTags()), {
    equals: (a, b) => a.length === b.length && a.every(([w, n], i) => w === b[i]?.[0] && n === b[i]?.[1]),
  })
  const [editing, setEditing] = createSignal<string | null>(null)
  let tagEditDone = false
  const commitTagRename = (from: string, raw: string) => {
    if (tagEditDone) return
    tagEditDone = true
    setEditing(null)
    const to = raw.trim()
    if (to && to !== from) applyRenameTag(from, to)
  }
  const applyRenameTag = (from: string, to: string) => {
    const cur = allTags()
    const next = renameTag(cur, from, to)
    const writes = Object.values(allLocals())
      .filter(({ card: c }) => cur[c]?.includes(from))
      .map(({ card: c }) => putLocalMetadata(c, (l) => withTags(l, () => next?.[c] ?? [])))
    if (writes.length) void Promise.all(writes).catch(() => notify.error(t("common.saveFailed")))
  }
  const applyDropTag = (word: string) => {
    const cur = allTags()
    const next = dropTag(cur, word)
    const writes = Object.values(allLocals())
      .filter(({ card: c }) => cur[c]?.includes(word))
      .map(({ card: c }) => putLocalMetadata(c, (l) => withTags(l, () => next?.[c] ?? [])))
    if (writes.length) void Promise.all(writes).catch(() => notify.error(t("common.deleteFailed")))
  }
  // in the app the player picks where the file goes, and may back out of the picker: the dialog then stays, on the
  // story it was opened for, to pick the other format or try again
  const saveExport = (e: MouseEvent & { currentTarget: HTMLAnchorElement }) => {
    const saving = onDownload(e)
    if (!saving) return exportDialog.close()
    void saving.then(
      (saved) => saved && exportDialog.close(),
      () => notify.error(t("common.actionFailed")),
    )
  }
  return (
    <>
      <Prompt controller={rename} title={renaming()?.kind === "chat" ? t("chat.rename") : t("side.renameStory")}>
        <form method="dialog" onSubmit={commitRename}>
          <TextInput
            enterkeyhint="done"
            value={renaming()?.title ?? ""}
            ref={(el) => {
              name = el
              queueMicrotask(() => el.select())
            }}
            aria-label={renaming()?.kind === "chat" ? t("chat.rename") : t("side.storyName")}
            placeholder={renaming()?.kind === "chat" ? undefined : t("stories.newStory")}
          />
          <div class="row">
            <Show when={renaming()?.kind === "chat"}>
              <Tip
                label={t("chat.retitle")}
                class="icon me-auto"
                disabled={!nameable()}
                onClick={() => void renameAgain()}
              >
                <Refresh aria-hidden="true" />
              </Tip>
            </Show>
            <button type="button" class="btn" onClick={() => rename.close()}>
              {t("common.cancel")}
            </button>
            <button type="submit" class="btn primary">
              {t("common.save")}
            </button>
          </div>
        </form>
      </Prompt>
      <Prompt
        controller={exportDialog}
        title={t("side.exportTitle", {
          title: exporting()?.title ?? t(exporting()?.kind === "chat" ? "chat.untitled" : "stories.newStory"),
        })}
      >
        <div class="row">
          <button type="button" class="btn" onClick={() => exportDialog.close()}>
            {t("common.cancel")}
          </button>
          <a
            class="btn"
            href={exporting() ? exportUrl(exporting()!.id, "json", exporting()!.kind) : undefined}
            download
            onClick={saveExport}
          >
            {t("side.exportJson")}
          </a>
          <a
            class="btn primary"
            href={exporting() ? exportUrl(exporting()!.id, "md", exporting()!.kind) : undefined}
            download
            onClick={saveExport}
          >
            {t("side.exportMd")}
          </a>
        </div>
      </Prompt>
      {/* the manager: a sheet, every story of this card with its star, the search, the cleanup */}
      <Manager
        chats={managingChats()}
        controller={manager}
        onOpen={openFromManager}
        onRename={openRename}
        onDelete={openDelete}
        onExport={openExport}
      />
      <Sheet controller={tagman} heading={t("tags.manage")} onOpenChange={(open) => open && setEditing(null)}>
        <div class={["manager", "tagman", sheetBody]}>
          <Show
            when={counts().length}
            fallback={
              <div class={sheetEmpty}>
                <span>{t("tags.empty")}</span>
              </div>
            }
          >
            <div class="tagman-chips scroller" role="list">
              <For each={counts()} keyed={([w]) => w}>
                {(row) => (
                  <span class="chip bg-surface-2 hairline" role="listitem">
                    <Show
                      when={editing() === row()[0]}
                      fallback={
                        <button
                          type="button"
                          class="word text-ink font-medium hover:underline hover:underline-offset-[3px]"
                          aria-label={`${row()[0]} · ${t("tags.rename")}`}
                          onClick={() => {
                            tagEditDone = false
                            setEditing(row()[0])
                          }}
                        >
                          {row()[0]}
                        </button>
                      }
                    >
                      <TextInput
                        class="min-w-12 max-w-40 py-half px-1 text-footnote [@media(hover:none),(pointer:coarse)]:text-field"
                        enterkeyhint="done"
                        defaultValue={row()[0]} // read when Enter or blur takes it; the row can be redrawn meanwhile
                        size={Math.max(row()[0].length + 2, 4)}
                        aria-label={t("tags.rename")}
                        ref={(el) => queueMicrotask(() => el.select())}
                        onBlur={(e) => commitTagRename(row()[0], e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.isComposing || e.keyCode === 229) return // an IME's confirming key is not a commit
                          if (e.key === "Escape") {
                            e.preventDefault() // the field's Escape, not the dialog's
                            e.stopPropagation()
                            tagEditDone = true
                            setEditing(null)
                          } else if (e.key === "Enter") {
                            e.preventDefault()
                            commitTagRename(row()[0], e.currentTarget.value)
                          }
                        }}
                      />
                    </Show>
                    <span class="text-caption tabular-nums text-ink-3">{row()[1]}</span>
                    <button
                      type="button"
                      class="del rounded-pill text-ink-3 hover:bg-alpha-2 hover:text-danger active:bg-alpha-2 active:text-danger"
                      aria-label={`${row()[0]} · ${t("common.delete")}`}
                      onClick={() => {
                        const [word, n] = row()
                        ask(t("tags.confirmDelete", { tag: word, n }), () => applyDropTag(word))
                      }}
                    >
                      <Close aria-hidden="true" />
                    </button>
                  </span>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Sheet>
      {/* the picker: a search over the player's personas and their rows, the card's own first; made and edited on
        the settings page */}
      <Sheet
        controller={picker}
        focus="input[type=search]"
        onOpenChange={(open) => open && setQ("")}
        heading={t("side.pickPersona")}
        tools={
          <button type="button" class="btn sm ghost" onClick={manage}>
            {t("side.managePersonas")}
          </button>
        }
      >
        <Show when={play()}>
          <div class={`picker ${sheetBody}`} ref={(el) => (pickerBox = el)}>
            <SearchField
              class="input-box sm"
              layered
              value={q()}
              onInput={setQ}
              placeholder={t("side.searchPersonas")}
              label={t("side.searchPersonasLabel")}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  const first = pickerBox?.querySelector<HTMLElement>('[role="option"]')
                  if (first) {
                    e.preventDefault()
                    first.focus()
                  }
                } else if (e.key === "Enter") {
                  const choice = topPersonaChoice()
                  if (choice !== null) {
                    e.preventDefault()
                    picker.close()
                    pick(choice)
                  }
                }
              }}
            />
            <Show
              when={showCard() || showNone() || hits().length}
              fallback={
                <div class={sheetEmpty}>
                  <span>{t("side.noPersonaMatch", { q: q().trim() })}</span>
                </div>
              }
            >
              <Listbox
                class="scroller flex-1 min-h-0 overflow-y-auto overscroll-contain flex flex-col gap-2 -mx-2 py-1 px-2"
                aria-label={t("side.pickPersona")}
                activation="manual"
                loop
                deselectable
                value={picked()}
                onValueChange={(value) => {
                  const choice = value ?? picked()
                  picker.close()
                  if (choice !== null) pick(choice)
                }}
              >
                <Show when={showCard()}>
                  <ListboxItem value={CARD} class={pickerItem}>
                    <span class={pickerName}>{ofCard()}</span>
                    <Check class={pickerCheck} aria-hidden="true" />
                    <span class={pickerBio}>{t("play.cardPersona")}</span>
                  </ListboxItem>
                </Show>
                <Show when={showNone()}>
                  <ListboxItem value={NONE} class={pickerItem}>
                    <span class={pickerName}>{t("side.noPersona")}</span>
                    <Check class={pickerCheck} aria-hidden="true" />
                  </ListboxItem>
                </Show>
                <For each={hits()} keyed={(p) => p.id}>
                  {(p) => {
                    const bio = () => p().name.trim() && p().text.trim().split("\n")[0]
                    return (
                      <ListboxItem value={p().id} class={pickerItem}>
                        <span class={pickerName}>{personaDisplayName(p())}</span>
                        <Check class={pickerCheck} aria-hidden="true" />
                        <Show when={bio()}>{(b) => <span class={pickerBio}>{b()}</span>}</Show>
                      </ListboxItem>
                    )
                  }}
                </For>
              </Listbox>
            </Show>
          </div>
        </Show>
      </Sheet>
    </>
  )
}
