import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { PipelinePolicy } from "@effect-tavern/runtime/src/plan.ts"
import { PALETTE_TAGS, type PackEntry, type PaletteTag } from "@effect-tavern/runtime/src/layer.ts"
import { expand } from "@effect-tavern/runtime/src/names.ts"
import { Button } from "@ui-sdk/solid/button"
import { Listbox, ListboxItem } from "@ui-sdk/solid/listbox"
import { createPopoverController, Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid/popover"
import { Toggle, ToggleGroup } from "@ui-sdk/solid/toggle"
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { stageWork, unsetWork } from "./active-work.ts"
import { lacksModel, type TaskRef } from "./agents.ts"
import { read } from "./bridge.ts"
import { blurField, dialogHandle, Modal } from "./controls.tsx"
import { Caret, Check, Stack, StarFill } from "./icons.tsx"
import { t, type Words, words } from "./i18n.ts"
import { hasMounts, MediaMounts, mountsOf } from "./media-mounts.tsx"
import { paletteLabel, writingLine } from "./pack.ts"
import { PageBack } from "./page-back.tsx"
import { prepareStory } from "./pages.ts"
import { pendingTable } from "./pending.ts"
import { PolicyReset, PolicyRows, saveStoryPolicy, type StageNotices, storyPolicy } from "./policy-fields.tsx"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { openSettings } from "./settings-navigation.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { UnsetWork } from "./unset-work.tsx"
import { card } from "./card-view.ts"
import { agents, cardTitle, packs, stories } from "./library.ts"
import { cardAlone, onCardPage, pendingLocalWrite, pickStoryPack, toggleAsset } from "./wire.ts"
import { wide } from "./viewport.ts"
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
  const savePolicy = async (sid: StoryId, next: PipelinePolicy | null) => {
    setError(null)
    if (!(await saveStoryPolicy(sid, next))) failed()
  }
  // whose pack the page picks: the open story's, or on the card's page the empty one Begin opens; with neither, a pick
  // makes that empty story first (`choose`)
  const packStory = () => (cardAlone(current()) ? undefined : ownStory())
  const selected = () => list().find((p) => p.id === view()?.pack)
  const selectedName = () => writingLine(view()?.pack, list())
  const groups = createMemo(() => palette(selected()?.entries ?? []), {
    equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  })
  const [error, setError] = createSignal<Words | null>(null)
  const failed = () => setError(words(() => t("writing.saveFailed")))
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
    setError(null)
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
    setError(null)
    if (!(await outputs.ask(outputKey(p), on, () => toggleAsset(owner, source, "products", p.id, on)))) failed()
  }
  const roles = read(agents)
  /** A key to where a stage's model is picked, while a task of it has none. */
  const picks = (tasks: readonly TaskRef[]): StageNotices["theater"] => {
    const task = tasks.find((x) => lacksModel(roles(), x))
    return (
      task && {
        label: t("policy.pickModel"),
        tone: "warn",
        onAction: () => openSettings("agents", task.agent, task.work),
      }
    )
  }
  /** What each stage that would run still lacks. The theaters stage runs what comes by itself: with the outputs beside it
   *  all off, or all by hand, it has nothing to do, and says that. */
  const notices = (): StageNotices => {
    const card = view()
    if (!card) return {}
    const { theater, ...rest } = stageWork(card, outputOn)
    const idle = () =>
      ({ label: t(card.layer.theaters.some(outputOn) ? "policy.manualOnly" : "policy.none"), tone: "muted" }) as const
    return {
      ...Object.fromEntries(Object.entries(rest).map(([stage, tasks]) => [stage, picks(tasks)])),
      theater: theater.length ? picks(theater) : idle(),
    }
  }
  /** The story whose companions the page sets: the one it stands on, or none, for the card's own choice. */
  const mountStory = () => (story() === undefined ? undefined : ownStoryRow())
  /** All of it at once, where the stages above each name but their first. */
  const unset = createMemo(
    () => {
      const card = view()
      const row = mountStory()
      if (!card || !row) return []
      return unsetWork(roles(), card, { policy: storyPolicy(row.id, row.policy), media: mountsOf(card, row) }, outputOn)
    },
    {
      equals: (a, b) => a.length === b.length && a.every((x, i) => x.role === b[i].role && x.work === b[i].work),
    },
  )
  const unsetList = createPopoverController()
  const entryDetails = dialogHandle()
  const [detail, setDetail] = createSignal<{ tag: PaletteTag; entry: PackEntry } | null>(null)
  const act = (write: Promise<unknown>) => {
    setError(null)
    write.catch(failed)
  }
  const picker = createPopoverController()
  const choice = () => view()?.pack ?? null
  const key = (id: string | null) => JSON.stringify(id)
  const options = createMemo(() => [
    { id: null, title: t("writing.noPack"), star: false },
    ...list().map((p) => ({ id: p.id, title: p.name || t("prompts.untitled"), star: !!p.default })),
  ])
  const choose = (value: string | null) => {
    picker.close()
    if (value === null || value === key(choice())) return
    const item = options().find((o) => key(o.id) === value)
    if (!item) return
    const s = packStory()
    if (s !== undefined) {
      act(pickStoryPack(s, item.id))
      return
    }
    const id = cid()
    if (!id) return
    act(prepareStory(id).then((created) => (created !== null ? pickStoryPack(created, item.id) : undefined)))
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
  let pageEl: HTMLDivElement | undefined
  return (
    <div class="inspect wpage overscroll-contain text-body" ref={pageEl}>
      <article class="wsheet w-full max-w-[76rem] mx-auto grid" aria-label={t("writing.title")}>
        <div class="wleft flex flex-col min-w-0 min-h-0 gap-3">
          <header class="whead flex flex-none flex-wrap items-center gap-2">
            <PageBack />
            <h1 class="m-0 truncate text-title font-[650] leading-tight tracking-[-0.02em]">{t("writing.title")}</h1>
            <Show when={cardTitle(view())}>{(name) => <span class="tag clip">{name()}</span>}</Show>
            <div class="ms-auto flex items-center gap-1.5 min-w-0">
              <Popover
                controller={picker}
                presentation={wide() ? "popover" : "sheet"}
                onOpenChange={(open) => {
                  if (open) blurField()
                }}
              >
                <PopoverTrigger
                  type="button"
                  class="pack-badge inline-flex items-center max-w-[14rem] gap-1 h-7 px-3 rounded-pill text-ink text-footnote font-[550]"
                  aria-label={t("writing.pickPack")}
                >
                  <Show when={selected()?.default}>
                    <StarFill class="size-3 flex-none opacity-[0.78]" aria-hidden="true" />
                  </Show>
                  <span class="truncate">{selectedName()}</span>
                  <Caret class="size-3 flex-none opacity-[0.78]" aria-hidden="true" />
                </PopoverTrigger>
                <PopoverContent
                  class="popup-list wpack-pop flex flex-col p-2 gap-1.5"
                  aria-label={t("settings.packs")}
                  side="bottom"
                  align="end"
                  sideOffset={6}
                  collisionPadding={8}
                >
                  <Listbox
                    class="writing-picks max-h-[min(18rem,50dvh)] overflow-y-auto"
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
                        </ListboxItem>
                      )}
                    </For>
                  </Listbox>
                  <div class="flex justify-end pt-0.5">
                    <Button
                      type="button"
                      class="btn sm ghost"
                      onClick={() => {
                        picker.close()
                        openSettings("packs", selected()?.id)
                      }}
                    >
                      {t("writing.managePacks")}
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>
              <Button
                type="button"
                class="icon"
                aria-label={t("promptTree.preview")}
                data-tip={t("promptTree.preview")}
                onClick={() => void preview()}
              >
                <Stack />
              </Button>
            </div>
          </header>
          <Show when={error()}>
            {(message) => (
              <p class="warn" role="alert">
                {message().text()}
              </p>
            )}
          </Show>
          <Show when={groups().length}>
            <section class="flex flex-col flex-none min-h-0 gap-1.5" aria-label={t("writing.palette")}>
              <h3>{t("writing.palette")}</h3>
              <div class="sw-grid grid grid-cols-[minmax(0,1fr)]">
                <For each={groups()} keyed={(group) => group.tag}>
                  {(group) => (
                    <section
                      class="sw-card flex flex-col min-w-0 gap-1 py-2 px-3 rounded-card bg-surface-2 shadow-1"
                      aria-label={paletteLabel(group().tag)}
                    >
                      <div class="flex items-center flex-wrap justify-between gap-y-1.5 gap-x-3 min-w-0">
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
                      <div class="min-w-0 [block-size:1lh] text-caption text-ink-3 leading-body overflow-hidden">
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
                                  <span class="sw-sentence block truncate m-0 [font:inherit]">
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
          <Show when={story()}>
            {(sid) => (
              <section class="flex flex-col flex-none gap-1.5" aria-labelledby="writing-policy">
                <div class="flex items-center justify-between min-h-control-sm">
                  <h3 id="writing-policy">{t("policy.title")}</h3>
                  <div class="flex items-center gap-1">
                    <Show when={unset().length}>
                      <Popover controller={unsetList} presentation={wide() ? "popover" : "sheet"}>
                        <PopoverTrigger type="button" class="policy-notice unset-work" data-tone="warn">
                          {t("agents.unsetTasks", { n: unset().length })}
                        </PopoverTrigger>
                        <PopoverContent
                          class="popup-list"
                          aria-label={t("agents.unsetTasks", { n: unset().length })}
                          side="bottom"
                          align="end"
                          sideOffset={4}
                        >
                          <UnsetWork
                            tasks={unset()}
                            onPick={({ role, work }) => {
                              unsetList.close()
                              openSettings("agents", role.definition.id, work)
                            }}
                          />
                        </PopoverContent>
                      </Popover>
                    </Show>
                    <PolicyReset
                      policy={storyPolicy(sid(), ownStoryRow()?.policy)}
                      onReset={() => void savePolicy(sid(), null)}
                    />
                  </div>
                </div>
                <PolicyRows
                  label={t("policy.title")}
                  scope="story"
                  baseline={view()?.pipeline}
                  policy={storyPolicy(sid(), ownStoryRow()?.policy)}
                  plan={view()?.plan}
                  notices={notices()}
                  onPick={(next) => void savePolicy(sid(), next)}
                />
              </section>
            )}
          </Show>
          <Show when={hasMounts(cid()) && view()}>
            {(card) => (
              <section
                class="flex flex-none flex-wrap items-center justify-between gap-x-3 gap-y-1"
                aria-labelledby="writing-media"
              >
                <h3 id="writing-media">{t("readings.media")}</h3>
                <MediaMounts view={card()} story={mountStory()} onFailed={failed} />
              </section>
            )}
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
                      class="btn"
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
    </div>
  )
}
