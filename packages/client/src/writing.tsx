import { PALETTE_TAGS, type PackEntry, type PaletteTag } from "@effect-tavern/runtime/src/layer.ts"
import { expand } from "@effect-tavern/runtime/src/names.ts"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import { Listbox, ListboxItem } from "@ui-sdk/solid/listbox"
import { Toggle, ToggleGroup } from "@ui-sdk/solid/toggle"
import { createEffect, createMemo, createSignal, createStore, For, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import { blurField, dialogHandle, Modal } from "./controls.tsx"
import { Back, Caret, Check, Next, Stack, StarFill } from "./icons.tsx"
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

function PaletteRail(props: {
  tag: PaletteTag
  items: readonly PackEntry[]
  activeId: string | null
  disabled: boolean
  onSelect: (id: string | null) => void
}) {
  let railEl: HTMLDivElement | undefined
  let indEl: HTMLSpanElement | undefined
  const measure = (id: string | null, animate: boolean) => {
    const rail = railEl
    const ind = indEl
    if (!rail || !ind) return
    const active = id ? rail.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(id)}"]`) : null
    if (!active) {
      delete ind.dataset.visible
      ind.dataset.motion = "none"
      return
    }
    ind.dataset.motion = animate ? "slide" : "none"
    ind.style.left = `${active.offsetLeft}px`
    ind.style.top = `${active.offsetTop}px`
    ind.style.width = `${active.offsetWidth}px`
    ind.style.height = `${active.offsetHeight}px`
    ind.dataset.visible = "true"
  }
  onSettled(() => {
    const rail = railEl
    if (!rail) return
    const observer = new ResizeObserver(() => measure(props.activeId, false))
    observer.observe(rail)
    measure(props.activeId, false)
    return () => observer.disconnect()
  })
  createEffect(
    () => [props.activeId, props.items.map((item) => item.id).join("\0")] as const,
    ([id], prev) => {
      measure(id, prev !== undefined && prev[0] !== null && id !== null)
    },
  )
  return (
    <ToggleGroup
      class="sw-rail"
      ref={railEl}
      aria-label={paletteLabel(props.tag)}
      disabled={props.disabled}
      value={props.activeId ? [props.activeId] : []}
      onValueChange={(next) => props.onSelect(next[0] ?? null)}
    >
      <span class="sw-rail-ind" ref={indEl} aria-hidden="true" />
      <For each={props.items} keyed={(entry) => entry.id}>
        {(entry, index) => (
          <Toggle
            class="sw-rail-item"
            value={entry().id}
            data-entry-id={entry().id}
            aria-label={[paletteLabel(props.tag), index() + 1, entry().title || t("prompts.untitled")].join(" · ")}
          >
            {entry().title || t("prompts.untitled")}
          </Toggle>
        )}
      </For>
    </ToggleGroup>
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
  const [pending, setPending] = createStore<Record<string, { id: string | null; sequence: number }>>({})
  let sequence = 0
  const groupKey = (tag: PaletteTag) => JSON.stringify([selected()?.id, tag])
  const activeId = (group: { tag: PaletteTag; items: readonly PackEntry[] }): string | null => {
    const key = groupKey(group.tag)
    if (key in pending) return pending[key].id
    return group.items.find((entry) => entry.enabled !== false)?.id ?? null
  }
  const entryText = (entry: PackEntry) =>
    expand([entry.text, ...(entry.sections ?? []).map((s) => s.text)].filter(Boolean).join("\n\n"), view()?.layer.names)
  const selectInGroup = async (group: { tag: PaletteTag; items: readonly PackEntry[] }, nextId: string | null) => {
    const prevId = activeId(group)
    if (nextId === prevId) return
    const targetId = nextId ?? prevId
    if (!targetId) return
    const source = selected()!.id
    const key = groupKey(group.tag)
    const order = ++sequence
    setPending((draft) => {
      draft[key] = { id: nextId, sequence: order }
    })
    setError("")
    try {
      await toggleAsset("packs", source, "entries", targetId, nextId !== null)
    } catch {
      setError(t("writing.saveFailed"))
    } finally {
      setPending((draft) => {
        if (draft[key]?.sequence === order) delete draft[key]
      })
    }
  }
  const entryDetails = dialogHandle()
  const [detail, setDetail] = createSignal<{ tag: PaletteTag; entry: PackEntry } | null>(null)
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
                    <section class="sw-card" aria-label={paletteLabel(group().tag)}>
                      <div class="sw-head">
                        <h4 class="sw-title">{paletteLabel(group().tag)}</h4>
                        <PaletteRail
                          tag={group().tag}
                          items={group().items}
                          activeId={activeId(group())}
                          disabled={busy()}
                          onSelect={(id) => void selectInGroup(group(), id)}
                        />
                      </div>
                      <div class="sw-preview">
                        <Show when={activeId(group())}>
                          {(id) => {
                            const entry = () => group().items.find((item) => item.id === id())
                            return (
                              <Show when={entry()?.id}>
                                <Button
                                  type="button"
                                  class="sw-preview-btn"
                                  aria-label={t("writing.readAsset", {
                                    name: [paletteLabel(group().tag), entry()!.title || t("prompts.untitled")].join(
                                      " · ",
                                    ),
                                  })}
                                  onClick={() => {
                                    const currentEntry = entry()
                                    if (!currentEntry) return
                                    setDetail({ tag: group().tag, entry: currentEntry })
                                    void entryDetails.open()
                                  }}
                                >
                                  <span class="sw-sentence">{entryText(entry()!)}</span>
                                </Button>
                              </Show>
                            )
                          }}
                        </Show>
                      </div>
                    </section>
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
      <Modal
        controller={entryDetails}
        title={detail() ? detail()!.entry.title || t("prompts.untitled") : t("writing.palette")}
      >
        <Show when={detail()}>
          {(item) => (
            <>
              <div class="modal-body">
                <div class="prod-tags">
                  <span class="tag">{paletteLabel(item().tag)}</span>
                  <span class="tag">{t("writing.fromPack", { name: selectedName() })}</span>
                </div>
                <p class="writing-body">{entryText(item().entry)}</p>
              </div>
              <Show when={selected()}>
                {(pack) => (
                  <div class="modal-foot">
                    <Button
                      class="btn sm"
                      onClick={() => {
                        entryDetails.close()
                        openSettings("packs", pack().id, { tab: "prompts", itemId: item().entry.id })
                      }}
                    >
                      {t("promptTree.jumpEditor")}
                    </Button>
                  </div>
                )}
              </Show>
            </>
          )}
        </Show>
      </Modal>
      <Modal controller={picker} title={t("settings.packs")}>
        <div class="modal-body writing-picker-body">
          <Listbox
            class="writing-picks"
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
                    <span class="clip">{option().title}</span>
                  </span>
                  <span class="writing-pick-end">
                    <Show when={option().star}>
                      <span class="tag">{t("common.default")}</span>
                    </Show>
                    <Check class="writing-pick-check" aria-hidden="true" />
                  </span>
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
