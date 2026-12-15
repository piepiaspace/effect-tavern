import { PALETTE_TAGS, type PackEntry, type PaletteTag } from "@effect-tavern/runtime/src/layer.ts"
import { expand } from "@effect-tavern/runtime/src/names.ts"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import { Listbox, ListboxItem } from "@ui-sdk/solid/listbox"
import { Toggle, ToggleGroup } from "@ui-sdk/solid/toggle"
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import { blurField, dialogHandle, Modal, Switch } from "./controls.tsx"
import { Back, Caret, Check, Next, Stack, StarFill } from "./icons.tsx"
import { t } from "./i18n.ts"
import { leaveInput } from "./layer-tabs.tsx"
import { cardNameKeys, paletteLabel, withPackName, writingLine } from "./pack.ts"
import { close } from "./pages.ts"
import { pendingTable } from "./pending.ts"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { openSettings } from "./settings-navigation.ts"
import { activeOf, card, cardTitle, isFreeChat, log, packs, stories, tabs } from "./store.ts"
import {
  onCardPage,
  pendingLocalWrite,
  pickLocalPack,
  pickStoryPack,
  putLocalNames,
  setStoryDreaming,
  toggleAsset,
} from "./wire.ts"
import { OutputsSection, type Output } from "./writing-outputs.tsx"

function palette(entries: readonly PackEntry[]) {
  return PALETTE_TAGS.map((tag) => ({ tag, items: entries.filter((entry) => entry.tag === tag) })).filter(
    (group) => group.items.length,
  )
}

function PaletteRail(props: {
  tag: PaletteTag
  items: readonly PackEntry[]
  activeId: string | null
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
  // Effects never compare, so the measure follows two memos: only a new active entry or a new id sequence re-measures,
  // not a fresh copy of the same entries (a product or a banned word changed in the pack).
  const active = createMemo(() => props.activeId)
  const ids = createMemo(() => props.items.map((item) => item.id).join("\0"))
  createEffect(
    () => [active(), ids()] as const,
    ([id], prev) => {
      measure(id, prev !== undefined && prev[0] !== null && id !== null)
    },
  )
  return (
    <ToggleGroup
      class="sw-rail flex-wrap max-w-full"
      ref={railEl}
      aria-label={paletteLabel(props.tag)}
      value={props.activeId ? [props.activeId] : []}
      onValueChange={(next) => props.onSelect(next[0] ?? null)}
    >
      <span class="sw-rail-ind" ref={indEl} aria-hidden="true" />
      <For each={props.items} keyed={(entry) => entry.id}>
        {(entry, index) => (
          <Toggle
            class="sw-rail-item relative max-w-full truncate"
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
  const ownStoryRow = () => stories()?.stories.find((row) => row.id === current().story && row.card === cid())
  const ownStory = () => ownStoryRow()?.id
  const story = () => (onCardPage(current()) ? undefined : ownStory())
  const dreamingOn = () => ownStoryRow()?.dreaming ?? view()?.dreaming ?? true
  const reuseStory = () => (onCardPage(current()) && log().nodes.size === 0 ? ownStory() : undefined)
  const canChoose = () => story() !== undefined || !isFreeChat(view())
  const selected = () => list().find((p) => p.id === view()?.pack)
  const selectedName = () => writingLine(view()?.pack, list())
  const groups = createMemo(() => palette(selected()?.entries ?? []), {
    equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  })
  const [error, setError] = createSignal("")
  const failed = () => setError(t("writing.saveFailed"))
  const pending = pendingTable<string | null>()
  const groupKey = (tag: PaletteTag) => JSON.stringify([selected()?.id, tag])
  const activeId = (group: { tag: PaletteTag; items: readonly PackEntry[] }): string | null =>
    pending.shown(groupKey(group.tag), group.items.find((entry) => entry.enabled !== false)?.id ?? null)
  const entryText = (entry: PackEntry) =>
    expand([entry.text, ...(entry.sections ?? []).map((s) => s.text)].filter(Boolean).join("\n\n"), view()?.layer.names)
  const selectInGroup = async (group: { tag: PaletteTag; items: readonly PackEntry[] }, nextId: string | null) => {
    const prevId = activeId(group)
    if (nextId === prevId) return
    const targetId = nextId ?? prevId
    if (!targetId) return
    const source = selected()!.id
    setError("")
    const ok = await pending.ask(groupKey(group.tag), nextId, () =>
      toggleAsset("packs", source, "entries", targetId, nextId !== null),
    )
    if (!ok) failed()
  }
  const outputs = pendingTable<boolean>()
  const outputKey = (p: Output) => JSON.stringify([p.from, p.id])
  const outputOn = (p: Output) => outputs.shown(outputKey(p), p.on !== false)
  const toggleOutput = async (p: Output) => {
    const on = !outputOn(p)
    const owner = p.from === "card" ? "cards" : "packs"
    const source = p.from === "card" ? cid()! : p.from
    setError("")
    if (!(await outputs.ask(outputKey(p), on, () => toggleAsset(owner, source, "products", p.id, on)))) failed()
  }
  const entryDetails = dialogHandle()
  const [detail, setDetail] = createSignal<{ tag: PaletteTag; entry: PackEntry } | null>(null)
  const act = (write: Promise<unknown>) => {
    setError("")
    write.catch(failed)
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
    if (s === undefined) act(pickLocalPack(cid()!, id, reuseStory()))
    else if (id !== undefined) act(pickStoryPack(s, id))
  }
  const preview = async () => {
    const id = cid()
    const tab = current()
    blurField()
    try {
      await pendingLocalWrite()
      if (id && current() === tab) previewFromPlay({ cardId: id })
    } catch {
      failed()
    }
  }
  const names = createMemo(() => cardNameKeys(view()?.layer.holes, view()?.layer.names), {
    equals: (a, b) => a.length === b.length && a.every((name, i) => name === b[i]),
  })
  let pageEl: HTMLDivElement | undefined
  return (
    <div class="inspect wpage overscroll-contain text-body" ref={pageEl}>
      <article class="wsheet w-full max-w-[76rem] mx-auto grid" aria-label={t("writing.title")}>
        <div class="wleft flex flex-col min-w-0 min-h-0 gap-4">
          <header class="whead flex flex-none items-center gap-2">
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
            <h1 class="m-0 truncate text-title font-[650] leading-tight tracking-[-0.02em]">
              {isFreeChat(view()) ? t("writing.freeChatTitle") : t("writing.title")}
            </h1>
            <Show when={cardTitle(view())}>{(name) => <span class="tag clip">{name()}</span>}</Show>
            <Button
              type="button"
              class="icon ms-auto"
              aria-label={t("promptTree.preview")}
              data-tip={t("promptTree.preview")}
              onClick={() => void preview()}
            >
              <Stack />
            </Button>
          </header>
          <Show when={error()}>
            {(message) => (
              <p class="py-2 px-3 rounded-base bg-warn-soft text-warn text-footnote" role="alert">
                {message()}
              </p>
            )}
          </Show>
          <div
            class="wstrip flex-col flex-none min-w-0 py-3 px-4 rounded-card bg-surface-2 shadow-1"
            data-has-names={names().length ? "true" : undefined}
          >
            <div class="flex flex-col gap-2 min-w-0">
              <span class="text-caption font-semibold text-ink-3">{t("settings.packs")}</span>
              <Show
                when={canChoose()}
                fallback={
                  <span class="pack-badge inline-flex items-center self-start max-w-full gap-1 h-7 px-3 rounded-pill text-ink text-footnote font-[550]">
                    <span class="truncate">{selectedName()}</span>
                  </span>
                }
              >
                <Button
                  type="button"
                  class="pack-badge inline-flex items-center self-start max-w-full gap-1 h-7 px-3 rounded-pill text-ink text-footnote font-[550]"
                  aria-label={t("writing.pickPack")}
                  onClick={() => {
                    blurField()
                    void picker.open()
                  }}
                >
                  <Show when={selected()?.default}>
                    <StarFill class="size-3 flex-none opacity-[0.78]" aria-hidden="true" />
                  </Show>
                  <span class="truncate">{selectedName()}</span>
                  <Caret class="size-3 flex-none opacity-[0.78]" aria-hidden="true" />
                </Button>
              </Show>
            </div>
            <Show when={names().length}>
              <div class="wstrip-names flex flex-col gap-2 min-w-0">
                <span class="text-caption font-semibold text-ink-3">{t("packs.names")}</span>
                <div class="name-chips">
                  <For each={names()} keyed={(name) => name}>
                    {(name) => {
                      const [draft, setDraft] = createSignal<string>()
                      const saved = () => view()?.local.names?.[name()] ?? view()?.layer.names[name()] ?? ""
                      const commit = async (value: string) => {
                        const key = name()
                        try {
                          if (value !== saved()) await putLocalNames(cid()!, (row) => withPackName(row, key, value))
                          if (draft() === value) setDraft(undefined)
                        } catch {
                          failed()
                        }
                      }
                      return (
                        <label
                          class="name-chip"
                          data-unfilled={view()?.layer.holes.includes(name()) ? "true" : undefined}
                        >
                          <span class="hole-key">{"{{" + name() + "}}"}</span>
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
          <Show when={story()}>
            {(sid) => (
              <div class="flex items-center justify-between gap-3 py-3 px-4 rounded-card bg-surface-2 shadow-1">
                <span class="text-footnote font-semibold text-ink-2">{t("workshop.dreaming")}</span>
                <Switch
                  label={t("workshop.dreaming")}
                  on={dreamingOn()}
                  onFlip={() => act(setStoryDreaming(sid(), !dreamingOn()))}
                />
              </div>
            )}
          </Show>
          <Show when={groups().length}>
            <section class="flex flex-col flex-none min-h-0 gap-2" aria-label={t("writing.palette")}>
              <h3>{t("writing.palette")}</h3>
              <div class="sw-grid grid grid-cols-[minmax(0,1fr)]">
                <For each={groups()} keyed={(group) => group.tag}>
                  {(group) => (
                    <section
                      class="sw-card flex flex-col min-w-0 gap-2 py-3 px-4 rounded-card bg-surface-2 shadow-1"
                      aria-label={paletteLabel(group().tag)}
                    >
                      <div class="flex items-center flex-wrap justify-between gap-y-2 gap-x-3 min-w-0">
                        <h4 class="sw-title flex-none text-footnote font-semibold text-ink-2">
                          {paletteLabel(group().tag)}
                        </h4>
                        <PaletteRail
                          tag={group().tag}
                          items={group().items}
                          activeId={activeId(group())}
                          onSelect={(id) => void selectInGroup(group(), id)}
                        />
                      </div>
                      <div class="min-w-0 [block-size:2lh] text-caption text-ink-3 leading-body overflow-hidden">
                        <Show when={activeId(group())}>
                          {(id) => {
                            const entry = () => group().items.find((item) => item.id === id())
                            return (
                              <Show when={entry()?.id}>
                                <Button
                                  type="button"
                                  class="sw-preview-btn block w-full max-h-full p-0 rounded-sm bg-transparent [font:inherit] [line-height:inherit] text-start"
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
                                  <span class="sw-sentence m-0 [font:inherit] wrap-anywhere">
                                    {entryText(entry()!)}
                                  </span>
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
        <OutputsSection pageEl={() => pageEl} on={outputOn} onToggle={(p) => void toggleOutput(p)} />
      </article>
      <Modal
        controller={entryDetails}
        title={detail() ? detail()!.entry.title || t("prompts.untitled") : t("writing.palette")}
      >
        <Show when={detail()}>
          {(item) => (
            <>
              <div class="modal-body">
                <div class="flex min-w-0 gap-1">
                  <span class="tag">{paletteLabel(item().tag)}</span>
                  <span class="tag">{t("writing.fromPack", { name: selectedName() })}</span>
                </div>
                <p class="writing-body whitespace-pre-wrap wrap-anywhere">{entryText(item().entry)}</p>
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
        <div class="modal-body pt-2 px-3 pb-3">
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
                  <span class="inline-flex items-center gap-1 min-w-0">
                    <Show when={option().star}>
                      <StarFill class="size-3 flex-none opacity-[0.78]" aria-hidden="true" />
                    </Show>
                    <span class="truncate">{option().title}</span>
                  </span>
                  <span class="inline-flex items-center gap-2">
                    <Show when={option().star}>
                      <span class="tag">{t("common.default")}</span>
                    </Show>
                    <Check class="writing-pick-check size-[14px] flex-none text-ink" aria-hidden="true" />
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
