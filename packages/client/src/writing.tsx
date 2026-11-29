import { PALETTE_TAGS, type PackEntry } from "@effect-tavern/runtime/src/layer.ts"
import { expand } from "@effect-tavern/runtime/src/names.ts"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import { Listbox, ListboxItem } from "@ui-sdk/solid/listbox"
import { Toggle } from "@ui-sdk/solid/toggle"
import { createMemo, createSignal, createStore, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { blurField, dialogHandle, Modal } from "./controls.tsx"
import { Back, Caret, Next, Stack, StarFill } from "./icons.tsx"
import { t } from "./i18n.ts"
import { leaveInput } from "./layer-tabs.tsx"
import { cardNameKeys, paletteLabel, withPackName, writingLine } from "./pack.ts"
import { close } from "./pages.ts"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { openSettings } from "./settings-navigation.ts"
import { activeOf, card, cardTitle, isFreeChat, log, packs, stories, tabs } from "./store.ts"
import {
  onCardPage,
  pendingLocalWrite,
  pickLocalPack,
  pickStoryPack,
  putLocalNames,
  refreshActiveCard,
  toggleAsset,
} from "./wire.ts"
import { OutputsSection } from "./writing-outputs.tsx"

function palette(entries: readonly PackEntry[]) {
  return PALETTE_TAGS.map((tag) => ({ tag, items: entries.filter((entry) => entry.tag === tag) })).filter(
    (group) => group.items.length,
  )
}

export const WritingPage = () => {
  const view = read(card)
  const list = read(packs)
  const current = () => activeOf(tabs())
  const cid = () => view()?.id
  const ownStory = () => stories()?.stories.find((row) => row.id === current().story && row.card === cid())?.id
  const story = () => (onCardPage(current()) ? undefined : ownStory())
  const reuseStory = () => (onCardPage(current()) && log().nodes.size === 0 ? ownStory() : undefined)
  const canChoose = () => story() !== undefined || !isFreeChat(view())
  const selected = () => list().find((p) => p.id === view()?.pack)
  const selectedName = () => writingLine(view()?.pack, list())
  const groups = createMemo(() => palette(selected()?.entries ?? []))
  const [error, setError] = createSignal("")
  const [pending, setPending] = createStore<Record<string, { on: boolean; sequence: number }>>({})
  let sequence = 0
  const entryKey = (entry: PackEntry) => JSON.stringify([selected()?.id, entry.id])
  const enabled = (entry: PackEntry) => pending[entryKey(entry)]?.on ?? entry.enabled !== false
  const flipEntry = async (entry: PackEntry, on: boolean) => {
    const source = selected()!.id
    const key = entryKey(entry)
    const order = ++sequence
    setPending((draft) => {
      draft[key] = { on, sequence: order }
    })
    setError("")
    try {
      await toggleAsset("packs", source, "entries", entry.id, on)
    } catch {
      setError(t("writing.saveFailed"))
    } finally {
      setPending((draft) => {
        if (draft[key]?.sequence === order) delete draft[key]
      })
    }
  }
  const [busy, setBusy] = createSignal(false)
  const save = async (write: () => Promise<unknown>) => {
    if (busy()) return
    setBusy(true)
    setError("")
    try {
      await write()
    } catch {
      setError(t("writing.saveFailed"))
    } finally {
      setBusy(false)
    }
  }
  const picker = dialogHandle()
  const choice = () => (story() === undefined ? view()?.local.pack : view()?.pack)
  const key = (id: string | null | undefined) => JSON.stringify(id) ?? "follow"
  const options = createMemo(() => [
    ...(story() === undefined ? [{ id: undefined, title: t("writing.followPack"), star: false }] : []),
    { id: null, title: t("writing.noPack"), star: false },
    ...list().map((p) => ({ id: p.id, title: p.name || t("prompts.untitled"), star: !!p.default })),
  ])
  const choose = (value: string | null) => {
    const item = options().find((o) => key(o.id) === (value ?? key(choice())))
    if (!item) return
    picker.close()
    const s = story()
    const id = item.id
    if (s === undefined) void save(() => pickLocalPack(cid()!, id, reuseStory()).then(refreshActiveCard))
    else if (id !== undefined) void save(() => pickStoryPack(s, id).then(refreshActiveCard))
  }
  const preview = async () => {
    const id = cid()
    const tab = current()
    blurField()
    try {
      await pendingLocalWrite()
      if (id && current() === tab) previewFromPlay({ cardId: id })
    } catch {
      setError(t("writing.saveFailed"))
    }
  }
  const names = () => cardNameKeys(view()?.layer.holes, view()?.layer.names)
  let pageEl: HTMLDivElement | undefined
  return (
    <div class="inspect wpage" ref={pageEl}>
      <article class="wsheet" aria-label={t("writing.title")}>
        <div class="wleft">
          <header class="whead">
            <Button
              type="button"
              class="icon"
              aria-label={t("common.backToStory")}
              onClick={() => {
                blurField()
                close()
              }}
            >
              <Back />
            </Button>
            <h1>{isFreeChat(view()) ? t("writing.freeChatTitle") : t("writing.title")}</h1>
            <Show when={cardTitle(view())}>{(name) => <span class="tag clip">{name()}</span>}</Show>
            <Button
              type="button"
              class="icon whead-actions"
              aria-label={t("promptTree.preview")}
              title={t("promptTree.preview")}
              onClick={() => void preview()}
            >
              <Stack />
            </Button>
          </header>
          <Show when={error()}>
            {(message) => (
              <p class="warn" role="alert">
                {message()}
              </p>
            )}
          </Show>
          <div class="wstrip" data-has-names={names().length ? "true" : undefined}>
            <div class="wstrip-group">
              <span class="wstrip-label">{t("settings.packs")}</span>
              <Show when={canChoose()} fallback={<span class="pack-badge">{selectedName()}</span>}>
                <Button
                  type="button"
                  class="pack-badge"
                  aria-label={t("writing.pickPack")}
                  disabled={busy()}
                  onClick={() => {
                    blurField()
                    void picker.open()
                  }}
                >
                  <Show when={selected()?.default}>
                    <StarFill class="pack-chip-mark" aria-hidden="true" />
                  </Show>
                  <span class="clip">{selectedName()}</span>
                  <Caret class="pack-chip-mark" aria-hidden="true" />
                </Button>
              </Show>
            </div>
            <Show when={names().length}>
              <div class="wstrip-group wstrip-names">
                <span class="wstrip-label">{t("packs.names")}</span>
                <div class="name-chips">
                  <For each={names()} keyed={(name) => name}>
                    {(name) => {
                      const [draft, setDraft] = createSignal<string>()
                      const saved = () => view()?.local.names?.[name()] ?? view()?.layer.names[name()] ?? ""
                      const commit = async (value: string) => {
                        const key = name()
                        try {
                          if (value !== saved()) {
                            await putLocalNames(cid()!, (row) => withPackName(row, key, value))
                            await refreshActiveCard()
                          }
                          if (draft() === value) setDraft(undefined)
                        } catch {
                          setError(t("writing.saveFailed"))
                        }
                      }
                      return (
                        <label
                          class="name-chip"
                          data-unfilled={view()?.layer.holes.includes(name()) ? "true" : undefined}
                        >
                          <span class="hole-key mono">{"{{" + name() + "}}"}</span>
                          <Input
                            value={draft() ?? saved()}
                            onValueChange={setDraft}
                            onBlur={(e) => void commit(e.currentTarget.value)}
                            placeholder={t("packs.unfilled")}
                            aria-label={name()}
                            enterkeyhint="done"
                            onKeyDown={leaveInput}
                          />
                        </label>
                      )
                    }}
                  </For>
                </div>
              </div>
            </Show>
          </div>
          <Show when={groups().length}>
            <section class="wsec" aria-label={t("writing.palette")}>
              <h3>{t("writing.palette")}</h3>
              <div class="sw-grid">
                <For each={groups()} keyed={(group) => group.tag}>
                  {(group) => (
                    <fieldset class="sw-card">
                      <legend>{paletteLabel(group().tag)}</legend>
                      <div class="sw-pills">
                        <For each={group().items} keyed={(entry) => entry.id}>
                          {(entry, index) => (
                            <Toggle
                              pressed={enabled(entry())}
                              disabled={busy()}
                              aria-label={[
                                paletteLabel(group().tag),
                                index() + 1,
                                entry().title || t("prompts.untitled"),
                              ].join(" · ")}
                              onPressedChange={(on) => void flipEntry(entry(), on)}
                            >
                              {entry().title || t("prompts.untitled")}
                            </Toggle>
                          )}
                        </For>
                      </div>
                      <div class="sw-preview">
                        <For each={group().items.filter(enabled)} keyed={(e) => e.id}>
                          {(e) => (
                            <p class="sw-sentence">
                              {expand(
                                [e().text, ...(e().sections ?? []).map((s) => s.text)].filter(Boolean).join("\n\n"),
                                view()?.layer.names,
                              )}
                            </p>
                          )}
                        </For>
                      </div>
                    </fieldset>
                  )}
                </For>
              </div>
            </section>
          </Show>
        </div>
        <OutputsSection
          pageEl={() => pageEl}
          disabled={busy()}
          onToggle={(p) =>
            save(() =>
              toggleAsset(
                p.from === "card" ? "cards" : "packs",
                p.from === "card" ? cid()! : p.from,
                "products",
                p.id,
                !p.on,
              ),
            )
          }
        />
      </article>
      <Modal controller={picker} title={t("settings.packs")}>
        <div class="modal-body">
          <Listbox
            aria-label={t("writing.packChoices")}
            activation="manual"
            loop
            deselectable
            value={key(choice())}
            onValueChange={choose}
          >
            <For each={options()} keyed={(option) => key(option.id)}>
              {(option) => (
                <ListboxItem class="writing-pick" value={key(option().id)}>
                  <span class="pack-pick-name">
                    <Show when={option().star}>
                      <StarFill class="pack-chip-mark" aria-hidden="true" />
                    </Show>
                    {option().title}
                  </span>
                  <Show when={option().star}>
                    <span class="tag">{t("common.default")}</span>
                  </Show>
                  <Show when={option().id === undefined}>
                    <small>{writingLine(list().find((p) => p.default)?.id, list())}</small>
                  </Show>
                </ListboxItem>
              )}
            </For>
          </Listbox>
        </div>
        <div class="modal-foot">
          <Button
            type="button"
            class="btn sm ghost"
            onClick={() => {
              picker.close()
              openSettings("packs", selected()?.id)
            }}
          >
            {t("writing.managePacks")} <Next aria-hidden="true" />
          </Button>
        </div>
      </Modal>
    </div>
  )
}
