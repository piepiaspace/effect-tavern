// The reader's play sheet on a phone (#223): the strip's `card › story ▾` opens it over the story, a short sheet at
// the thumb. Its head names the card and story in full. The upper block is the install's routing as the settings
// page's 默认模型 words it (connections.ts): by stage off, the main model and the default template; by stage on, the
// narrate stage's model and template, each able to follow the main one, which the row then names. The lower block is
// this story's persona and writing pack (the drawer's workspace rows, stories.ts `personaLine` and pack.ts
// `writingLine`), and a light foot leads to the prompt tree, the Inspector on the line's last node and the settings.
// A pick on a menu is written at once and the sheet stays; the persona picker rises over it and returns to it; a row
// that opens a page closes it. While a turn runs the menus and the persona are held (the server reads the routing at
// every stage call, so a change mid-turn would split it); the rest stays open to read. It is the phone's alone: the
// shell mounts it only under 72rem, and nothing it imports is a page the app loads lazily.
import { createMemo, For, onCleanup, Show } from "solid-js"
import { read } from "./bridge.ts"
import {
  HAT_NONE,
  hatLabel,
  hatOptions,
  modelOptions,
  pairKey,
  pairLabel,
  pairOf,
  stageHatValue,
  staleHatOption,
  staleModelOption,
  withDefaultPair,
  withMainHat,
  hatOf,
  withStageHat,
  withStagePair,
} from "./connections.ts"
import { dialogHandle, type DialogHandle, Menu, Segment } from "./controls.tsx"
import { openPicker } from "./dialogs.tsx"
import { Jump, Probe, Settings, Stack, User, Write } from "./icons.tsx"
import { MediaFrame } from "./lightbox.tsx"
import { activePortraits } from "./media.ts"
import { open } from "./pages.ts"
import { openPromptTree } from "./prompt-tree-state.ts"
import { Sheet } from "./sheet.tsx"
import { openSettings } from "./settings-navigation.ts"
import { canPickPersona, personaLine } from "./stories.ts"
import { card as cardAtom } from "./card-view.ts"
import { hats, nameTable, packs, personas, providers, routing, stories } from "./library.ts"
import { focusCard } from "./tab-state.ts"
import { path } from "./reading-line.ts"
import { working } from "./turn-state.ts"
import { writingLine } from "./pack.ts"
import { notify } from "./toast.ts"
import { executionOptions, narrationMode, policyWith, saveStoryPolicy, storyPolicy } from "./policy-fields.tsx"
import { putRouting } from "./wire.ts"
import { t } from "./i18n.ts"
import { StoryMounts } from "./external-mcp-mounts.tsx"

// the mounted sheet's handle: one per mount, so a sheet the viewport took away (wide again) is not reopened by it
let current: DialogHandle | undefined
/** Opens the play sheet; with none mounted (the desktop) it does nothing. */
export const openPlaySheet = (): void => void current?.open()
/** Closes it, for a way out of the reader taken from over it (the persona picker's 管理人设). */
export const closePlaySheet = (): void => void current?.close()

const playLbl = "inline-flex items-center gap-1 text-footnote font-semibold text-ink-2"
const playRow =
  "play-row flex items-center w-full min-h-control-lg px-3 gap-3 rounded-base bg-alpha-1 text-left hover:enabled:bg-alpha-2 active:enabled:bg-alpha-2"
const playRowLbl = `flex-none ${playLbl} [&_svg]:size-[13px] [&_svg]:text-ink-3`
const playRowVal = "val flex-1 min-w-0 truncate text-right text-ink text-footnote font-semibold"

export const PlaySheet = (props: { card: string; story: string; unnamed: boolean }) => {
  const sheet = dialogHandle()
  current = sheet
  onCleanup(() => {
    if (current === sheet) current = undefined
  })
  const list = read(providers)
  const route = read(routing)
  const hatList = read(hats)
  const busy = read(working)
  const line = read(path)
  const lib = read(stories)
  const at = read(focusCard)
  const view = read(cardAtom)
  const people = read(personas)
  const allPacks = read(packs)

  const portraits = activePortraits
  const pairs = createMemo(() => modelOptions(list(), read(nameTable)().names))
  // the template list is read again each time the settings open, mostly to the same rows: equal options are one value
  const hatChoices = createMemo(() => hatOptions(hatList()), {
    equals: (a, b) =>
      a.length === b.length &&
      a.every((o, i) => o.value === b[i]?.value && o.label === b[i]?.label && o.wrap === b[i]?.wrap),
  })
  const byStage = () => !!route().stages
  // what following the main model or template resolves to, named in the follow row and so on its trigger
  const mainModel = () => pairLabel(list(), route().default, read(nameTable)().names) ?? t("settings.unset")
  const mainHat = () => hatLabel(hatList(), route().hat) ?? t("settings.noHat")
  const narrateLabel = () => t("settings.stageNarrate")
  const story = () => lib()?.stories.find((s) => s.id === lib()?.current && s.card === at())
  const policy = () => {
    const row = story()
    return row && storyPolicy(row.id, row.policy)
  }
  const narration = () => narrationMode(view()?.pipeline, policy())
  const failed = () => notify.error(t("common.saveFailed"))
  const applyRoute = (edit: Parameters<typeof putRouting>[0]) => void putRouting(edit).catch(failed)
  /** A way to a page: the sheet goes first, so the page is not opened under it. */
  const leave = (go: () => void) => {
    sheet.close()
    go()
  }
  return (
    <Sheet
      controller={sheet}
      fit
      heading={
        <span>
          <span class="text-ink-2 font-medium">{props.card}</span>
          <span class="text-ink-3" aria-hidden="true">
            {" › "}
          </span>
          <span class={props.unnamed ? "text-ink-2 font-medium" : undefined}>{props.story}</span>
        </span>
      }
      footer={
        <footer class="flex flex-wrap justify-between gap-1 [&_svg]:size-[13px]">
          <button
            type="button"
            class="btn ghost"
            disabled={lib()?.current == null}
            onClick={() =>
              leave(() => {
                const cardId = at()
                if (cardId) openPromptTree({ owner: "play", cardId, storyId: lib()?.current ?? undefined })
              })
            }
          >
            <Stack aria-hidden="true" />
            <span>{t("side.promptTree")}</span>
          </button>
          <button
            type="button"
            class="btn ghost"
            disabled={line().length === 0}
            onClick={() => {
              const id = line().at(-1)?.id
              if (id !== undefined) leave(() => open({ inspect: id }))
            }}
          >
            <Probe aria-hidden="true" />
            <span>{t("side.inspector")}</span>
          </button>
          <button type="button" class="btn ghost" onClick={() => leave(() => openSettings())}>
            <Settings aria-hidden="true" />
            <span>{t("play.allSettings")}</span>
            <Jump aria-hidden="true" />
          </button>
        </footer>
      }
    >
      <div class="play scroller flex-initial min-h-0 overflow-y-auto overscroll-contain flex flex-col gap-3 pt-1 px-4 pb-4">
        <Show when={portraits().length}>
          <div
            class="play-portraits grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2 pb-3"
            role="region"
            aria-label={t("play.portraits")}
          >
            <For each={portraits()} keyed={(p) => p.id}>
              {(p) => (
                <div class="play-portrait flex items-center gap-2 min-w-0 p-1 rounded-card bg-alpha-1">
                  <MediaFrame
                    class="play-portrait-frame flex-none size-[44px] aspect-square rounded-base bg-surface-2 [&>.media-img]:object-[50%_20%] [&>.media-fallback]:p-1 [&>.media-fallback]:text-caption [&>.media-fallback]:leading-tight"
                    src={p().url}
                    focus={p().focus}
                    aspect={p().aspect}
                    label={p().label}
                    triggerLabel={p().slotLabel ? `${p().slotLabel} · ${p().label}` : p().label}
                    lightboxLabel={p().label}
                    lightbox
                  />
                  <div class="flex flex-col flex-1 min-w-0 gap-half">
                    <span class="play-portrait-slot truncate text-body font-semibold text-ink">
                      {p().slotLabel || p().label}
                    </span>
                    <Show when={p().slotLabel && p().itemLabel && p().itemLabel !== p().slotLabel}>
                      <span class="play-portrait-item truncate text-caption text-ink-2">{p().itemLabel}</span>
                    </Show>
                  </div>
                </div>
              )}
            </For>
          </div>
        </Show>
        <div class="flex flex-col gap-3">
          <div class="flex flex-col gap-1">
            <span class={playLbl}>{byStage() ? t("play.narrateModel") : t("settings.mainModel")}</span>
            <Menu
              label={byStage() ? t("play.narrateModel") : t("settings.mainModel")}
              placeholder={t("settings.unset")}
              disabled={busy()}
              value={
                byStage()
                  ? route().stages?.narrate
                    ? pairKey(route().stages!.narrate!)
                    : ""
                  : route().default && pairKey(route().default!)
              }
              options={
                byStage()
                  ? [{ value: "", label: t("play.followMainModel", { model: mainModel() }) }, ...pairs()]
                  : pairs()
              }
              stale={staleModelOption(
                list(),
                byStage() ? route().stages?.narrate : route().default,
                read(nameTable)().names,
              )}
              home={((byStage() && route().stages?.narrate) || route().default)?.provider}
              onPick={(k) =>
                applyRoute(byStage() ? withStagePair("narrate", k ? pairOf(k) : undefined) : withDefaultPair(pairOf(k)))
              }
            />
          </div>
          <div class="flex flex-col gap-1">
            <span class={playLbl}>
              {byStage() ? t("settings.stageHat", { stage: narrateLabel() }) : t("settings.mainHat")}
            </span>
            <Menu
              label={byStage() ? t("settings.stageHat", { stage: narrateLabel() }) : t("settings.mainHat")}
              disabled={busy() || narration() !== "direct"}
              value={byStage() ? stageHatValue(route(), "narrate") : (route().hat ?? "")}
              options={
                byStage()
                  ? [
                      { value: "", label: t("play.followMainHat", { hat: mainHat() }) },
                      { value: HAT_NONE, label: t("settings.noHat") },
                      ...hatChoices(),
                    ]
                  : [{ value: "", label: t("settings.noHat") }, ...hatChoices()]
              }
              stale={staleHatOption(hatList(), byStage() ? route().stageHats?.narrate : route().hat)}
              onPick={(v) => applyRoute(byStage() ? withStageHat("narrate", v) : withMainHat(hatOf(v)))}
            />
          </div>
          <Show when={story()}>
            {(row) => (
              <div class="flex items-center justify-between gap-2">
                <span class={playLbl}>{t("policy.narrate")}</span>
                <Segment
                  label={t("policy.narrate")}
                  value={narration()}
                  options={executionOptions(busy())}
                  onPick={(mode) => {
                    if (mode === "off") return
                    const next = policyWith(policy(), "narrate", mode, view()?.pipeline)
                    void saveStoryPolicy(row().id, next ?? null).then((ok) => {
                      if (!ok) failed()
                    })
                  }}
                />
              </div>
            )}
          </Show>
          <Show when={story()}>
            {(row) => (
              <StoryMounts
                policy={policy()}
                lookupTools={!!view()?.pipeline?.lookup}
                onPick={(next) => void saveStoryPolicy(row().id, next).then((ok) => !ok && failed())}
              />
            )}
          </Show>
        </div>
        <div class="play-story flex flex-col gap-2 pt-3">
          <button type="button" class={playRow} disabled={busy() || !canPickPersona(view(), at())} onClick={openPicker}>
            <span class={playRowLbl}>
              <User aria-hidden="true" />
              <span>{t("common.persona")}</span>
            </span>
            <span class={playRowVal}>{personaLine(people(), view(), at())}</span>
          </button>
          <button type="button" class={playRow} disabled={at() === null} onClick={() => leave(() => open("writing"))}>
            <span class={playRowLbl}>
              <Write aria-hidden="true" />
              <span>{t("side.writing")}</span>
            </span>
            <span class={playRowVal}>{writingLine(view()?.pack, allPacks())}</span>
          </button>
        </div>
      </div>
    </Sheet>
  )
}
