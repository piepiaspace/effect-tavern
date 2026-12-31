// The play sheet: everything this story is played with, in one place (play-choices.ts). It stands at the right on the
// canvas (a drawer) and rises from the foot on a phone, over whatever opened it: the reader's 写作 key or its strip's
// `card › story ▾`, the sidebar's tile, the card's page, the palette. Its head names the card and story in full; then
// the characters in play, the narrator's model and template, the persona, the writing pack with its palette, and the
// outputs in play. A part with a head folds under it to one line of what it holds (play-parts.tsx). A light foot leads to
// the prompt tree, the Inspector on the line's last node and, on a phone, the settings.
// A pick is written at once and the sheet stays: to this story alone, or, on a card with no story to show, to the draft
// Begin starts from. The narrator role, the pack and the card are never written here. The persona picker rises over the
// sheet and returns to it; a row that opens a page closes it. A turn that runs keeps the choices it began with, so
// nothing here waits for it.
import { PALETTE_TAGS } from "@effect-tavern/runtime/src/layer.ts"
import type { HatId, PackId } from "@effect-tavern/runtime/src/ids.ts"
import { USER_NAME } from "@effect-tavern/runtime/src/names.ts"
import { sameValue } from "@effect-tavern/runtime/src/same.ts"
import { productChoiceKey, type ProductRunMode } from "@effect-tavern/runtime/src/theater.ts"
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { read } from "./bridge.ts"
import { card as cardAtom } from "./card-view.ts"
import {
  hatOptions,
  modelOptions,
  pairKey,
  pairLabel,
  pairOf,
  staleHatOption,
  staleModelOption,
} from "./connections.ts"
import { dialogHandle, Drawer, Menu, Segment, TextInput } from "./controls.tsx"
import { openPicker } from "./dialogs.tsx"
import { t } from "./i18n.ts"
import { Caret, Close, Package, Probe, Settings, Stack } from "./icons.tsx"
import { cardTitle, hats, nameTable, packs, personas, providers, stories } from "./library.ts"
import { MediaFrame } from "./lightbox.tsx"
import { activePortraits } from "./media.ts"
import { packLine, productRole } from "./pack.ts"
import { leaveWithGuard, open } from "./pages.ts"
import {
  choose,
  chooseNarrator,
  narration as narrationAtom,
  outputs as outputsAtom,
  play as playAtom,
} from "./play-choices.ts"
import { entryTitle, Fold, Line, listed, PaletteRail } from "./play-parts.tsx"
import { narrates } from "./policy-fields.tsx"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { path } from "./reading-line.ts"
import { openSettings } from "./settings-navigation.ts"
import { Sheet } from "./sheet.tsx"
import { personaLine } from "./stories.ts"
import { Tip } from "./tooltip.tsx"
import { createTyped } from "./typed.ts"
import { wide } from "./viewport.ts"

interface Handle {
  readonly open: () => unknown
  readonly close: () => unknown
}
// the mounted one's handle: the drawer's or the sheet's, whichever the window has
let current: Handle | undefined
const mounted = (handle: Handle) => {
  current = handle
  onCleanup(() => {
    if (current === handle) current = undefined
  })
}
export const openPlaySheet = (): void => void current?.open()
/** Closes it, for a way out taken from over it (the persona picker's 管理人设). */
export const closePlaySheet = (): void => void current?.close()

// the menus' two words no id takes
const FOLLOW = ""
const NO_HAT = ":none"

const group = "flex flex-col gap-2"

const Portraits = () => (
  <div
    class="play-portraits grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2"
    role="region"
    aria-label={t("play.portraits")}
  >
    <For each={activePortraits()} keyed={(p) => p.id}>
      {(p) => (
        <div class="play-portrait flex items-center gap-2 min-w-0 p-1 rounded-card bg-alpha-1">
          <MediaFrame
            class="play-portrait-frame flex-none size-12 aspect-square rounded-base bg-surface-2 [&>.media-img]:object-[50%_20%] [&>.media-fallback]:p-1 [&>.media-fallback]:text-caption [&>.media-fallback]:leading-tight"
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
)

/** The narrator's model and template here: the role's own until the story takes another. */
const Narrator = () => {
  const list = read(providers)
  const hatList = read(hats)
  const narration = read(narrationAtom)
  const view = read(cardAtom)
  const names = () => read(nameTable)().names
  const models = createMemo(() => modelOptions(list(), names()))
  const hatOf = (id: HatId | undefined) =>
    id === undefined ? t("settings.noHat") : (hatList().find((h) => h.id === id)?.name ?? id)
  const hatValue = () => {
    const { hat } = narration().own
    return hat === undefined ? FOLLOW : (hat ?? NO_HAT)
  }
  return (
    <Fold
      part="narrator"
      title={t("agents.narrator")}
      summary={pairLabel(list(), narration().model, names()) ?? t("settings.unset")}
    >
      <Line label={t("chat.set.model")}>
        <Menu
          label={t("play.model")}
          value={narration().own.model ? pairKey(narration().own.model!) : FOLLOW}
          options={[
            {
              value: FOLLOW,
              label: t("play.followHost"),
              detail: pairLabel(list(), narration().host.model, names()) ?? t("settings.unset"),
            },
            ...models(),
          ]}
          stale={staleModelOption(list(), narration().own.model ?? undefined, names())}
          home={narration().model?.provider}
          onPick={(key) => chooseNarrator({ model: key === FOLLOW ? undefined : pairOf(key) })}
        />
      </Line>
      <Line label={t("chat.set.hat")}>
        <Menu<string>
          label={t("play.hat")}
          disabled={!narrates(view()?.pipeline)}
          value={hatValue()}
          options={[
            { value: FOLLOW, label: t("play.followHost"), detail: hatOf(narration().host.hat) },
            { value: NO_HAT, label: t("settings.noHat") },
            ...hatOptions(hatList()),
          ]}
          stale={staleHatOption(hatList(), narration().own.hat)}
          onPick={(id) =>
            chooseNarrator({
              hat: id === FOLLOW ? undefined : id === NO_HAT ? null : hatList().find((h) => h.id === id)?.id,
            })
          }
        />
      </Line>
    </Fold>
  )
}

/** One custom placeholder override for this story (blank clears the override). */
const NameRow = (props: { nameKey: string }) => {
  const play = read(playAtom)
  const view = read(cardAtom)
  const field = createTyped({
    record: () => `${play()?.card ?? ""}:${play()?.story ?? "draft"}:${props.nameKey}`,
    saved: () => play()?.choices.names[props.nameKey] ?? "",
    write: async (text) => {
      const now = play()
      if (!now) return
      const trimmed = text.trim()
      const { [props.nameKey]: _prev, ...rest } = now.choices.names
      const next = trimmed ? { ...rest, [props.nameKey]: trimmed } : rest
      if (!sameValue(next, now.choices.names)) await choose({ names: next })
    },
  })
  return (
    <Line label={props.nameKey}>
      <TextInput
        class="w-full min-w-0"
        enterkeyhint="done"
        aria-label={`${t("packs.names")} · ${props.nameKey}`}
        placeholder={play()?.pack?.names?.[props.nameKey] ?? view()?.own.names[props.nameKey]}
        value={field.text()}
        onInput={field.onInput}
        onChange={field.onChange}
        onBlur={field.onBlur}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault()
            e.currentTarget.blur()
          }
        }}
      />
    </Line>
  )
}

const NamesSection = () => {
  const play = read(playAtom)
  const view = read(cardAtom)
  const keys = createMemo(
    () => {
      const now = play()
      const v = view()
      if (!now || !v) return []
      return [...new Set([...v.layer.holes, ...Object.keys(now.choices.names)])].filter((k) => k !== USER_NAME)
    },
    { equals: sameValue },
  )
  return (
    <Show when={keys().length}>
      <Fold part="names" title={t("packs.names")} summary={listed(Object.values(play()?.choices.names ?? {}))}>
        <For each={keys()} keyed={(k) => k}>
          {(key) => <NameRow nameKey={key()} />}
        </For>
      </Fold>
    </Show>
  )
}

const Outputs = () => {
  const outputs = read(outputsAtom)
  const modes = (): { value: ProductRunMode; label: string }[] => [
    { value: "auto", label: t("play.auto") },
    { value: "manual", label: t("packs.manual") },
    { value: "off", label: t("play.off") },
  ]
  const label = (p: ReturnType<typeof outputs>[number]) => p.label || t(productRole(p))
  const on = () =>
    outputs()
      .filter((p) => p.mode !== "off")
      .map(label)
  return (
    <Show when={outputs().length}>
      <Fold part="outputs" title={t("packs.tabProducts")} summary={listed(on()) || t("play.off")}>
        <ul class="m-0 p-0 [list-style:''] flex flex-col gap-1">
          <For each={outputs()} keyed={(p) => productChoiceKey(p.from, p.id)}>
            {(p) => (
              <li class="play-output flex items-center gap-3 min-h-control">
                <span class="flex-1 min-w-0 truncate text-footnote text-ink">{label(p())}</span>
                <Segment
                  small
                  label={label(p())}
                  value={p().mode}
                  options={modes()}
                  onPick={(mode) => void choose({ products: { [productChoiceKey(p().from, p().id)]: mode } })}
                />
              </li>
            )}
          </For>
        </ul>
      </Fold>
    </Show>
  )
}

const Body = (props: { leave: (go: () => void) => void }) => {
  const play = read(playAtom)
  const view = read(cardAtom)
  const people = read(personas)
  const allPacks = read(packs)
  const palette = createMemo(
    () =>
      PALETTE_TAGS.map((tag) => ({ tag, entries: play()?.pack?.entries?.filter((e) => e.tag === tag) ?? [] })).filter(
        (g) => g.entries.length,
      ),
    { equals: sameValue },
  )
  const picked = () =>
    palette().flatMap(({ tag, entries }) =>
      entries.filter((e) => e.id === play()?.choices.palette[tag]).map(entryTitle),
    )
  return (
    <Show when={play()}>
      {(now) => (
        <div class="play flex flex-col gap-2">
          <Show when={now().story !== null && activePortraits().length}>
            <Portraits />
          </Show>
          <Narrator />
          <section class={group} aria-label={t("side.writing")}>
            <Line label={t("common.persona")}>
              <button
                type="button"
                class="select play-persona"
                aria-haspopup="dialog"
                aria-label={t("common.persona")}
                onClick={openPicker}
              >
                <span class="select-face">
                  <span class="label">{personaLine(people(), now().choices.persona, view()?.cardPersonaLabel)}</span>
                  <Caret class="caret" aria-hidden="true" />
                </span>
              </button>
            </Line>
            <Line label={t("settings.packs")}>
              <Menu<string>
                label={t("settings.packs")}
                value={now().choices.pack ?? FOLLOW}
                options={[
                  { value: FOLLOW, label: t("writing.noPack") },
                  ...allPacks().map((p) => ({ value: p.id, label: packLine(p) })),
                ]}
                onPick={(id) => {
                  const pack: PackId | null = allPacks().find((p) => p.id === id)?.id ?? null
                  void choose({ pack })
                }}
              />
              <Tip
                class="icon"
                label={t("writing.managePacks")}
                onClick={() => {
                  const { pack } = now().choices
                  props.leave(() => (pack ? openSettings("packs", pack) : openSettings("packs")))
                }}
              >
                <Package />
              </Tip>
            </Line>
          </section>
          <Show when={palette().length}>
            <Fold part="palette" title={t("writing.palette")} summary={listed(picked())} class="gap-3">
              <For each={palette()} keyed={(g) => g.tag}>
                {(g) => <PaletteRail tag={g().tag} entries={g().entries} />}
              </For>
            </Fold>
          </Show>
          <NamesSection />
          <Outputs />
        </div>
      )}
    </Show>
  )
}

const Heading = () => {
  const play = read(playAtom)
  const view = read(cardAtom)
  const lib = read(stories)
  const title = () => {
    const now = play()
    return now?.story == null ? null : (lib()?.stories.find((s) => s.id === now.story)?.title ?? null)
  }
  return (
    <span class="min-w-0">
      <span class="text-ink-2 font-medium">{cardTitle(view())}</span>
      <span class="text-ink-3" aria-hidden="true">
        {" › "}
      </span>
      <span class={title() === null ? "text-ink-2 font-medium" : undefined}>{title() ?? t("stories.newStory")}</span>
    </span>
  )
}

const Ways = (props: { leave: (go: () => void) => void }) => {
  const play = read(playAtom)
  const line = read(path)
  return (
    <>
      <button
        type="button"
        class="btn ghost"
        disabled={!play()}
        onClick={() => {
          const now = play()
          if (now) props.leave(() => previewFromPlay({ cardId: now.card }))
        }}
      >
        <Stack aria-hidden="true" />
        <span>{t("play.viewPrompt")}</span>
      </button>
      <button
        type="button"
        class="btn ghost"
        disabled={play()?.story == null || line().length === 0}
        onClick={() => {
          const id = line().at(-1)?.id
          if (id !== undefined) props.leave(() => open({ inspect: id }))
        }}
      >
        <Probe aria-hidden="true" />
        <span>{t("play.viewRecord")}</span>
      </button>
    </>
  )
}

const foot = "[&_svg]:size-[13px]"
/** A way to a page: the sheet goes first, and the sidebar with it, so the page is not opened under them. */
const leaving = (props: { onLeave: () => void }) => (go: () => void) => {
  closePlaySheet()
  props.onLeave()
  leaveWithGuard(go)
}

const PlayDrawer = (props: { onLeave: () => void }) => {
  const [isOpen, setOpen] = createSignal(false)
  const close = () => void setOpen(false)
  mounted({ open: () => setOpen(true), close })
  const leave = leaving(props)
  return (
    <Drawer open={isOpen()} label={t("side.writing")} onClose={close}>
      <div class="drawer-head">
        <h3>
          <Heading />
        </h3>
        <span class="spacer" />
        <button type="button" class="icon sm" aria-label={t("common.close")} onClick={close}>
          <Close />
        </button>
      </div>
      <div class="drawer-body scroller">
        <Body leave={leave} />
      </div>
      <div class={["drawer-foot", foot]}>
        <Ways leave={leave} />
      </div>
    </Drawer>
  )
}

const PhoneSheet = (props: { onLeave: () => void }) => {
  const sheet = dialogHandle()
  mounted(sheet)
  const leave = leaving(props)
  return (
    <Sheet
      controller={sheet}
      fit
      heading={<Heading />}
      footer={
        <footer class={["flex flex-wrap justify-between gap-1", foot]}>
          <Ways leave={leave} />
          <button type="button" class="btn ghost" onClick={() => leave(() => openSettings())}>
            <Settings aria-hidden="true" />
            <span>{t("play.allSettings")}</span>
          </button>
        </footer>
      }
    >
      <div class="scroller flex-initial min-h-0 overflow-y-auto overscroll-contain pt-1 px-4 pb-4">
        <Body leave={leave} />
      </div>
    </Sheet>
  )
}

/** `onLeave`: a page is opened from it, so what else lies over the page (the phone's sidebar) goes too. */
export const PlaySheet = (props: { onLeave: () => void }) => (
  <Show when={wide()} fallback={<PhoneSheet onLeave={props.onLeave} />}>
    <PlayDrawer onLeave={props.onLeave} />
  </Show>
)
