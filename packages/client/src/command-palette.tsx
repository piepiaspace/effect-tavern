// Desktop Command Palette (⌘K): @ui-sdk/solid/dialog + @ui-sdk/solid/command + @ui-sdk/solid/shortcuts.
import { Button } from "@ui-sdk/solid/button"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandItemIcon,
  CommandItemText,
  CommandList,
  CommandSeparator,
  CommandShortcut,
  createCommandController,
  type CommandData,
  type CommandDataItem,
} from "@ui-sdk/solid/command"
import { Dialog, DialogBackdrop, DialogContent, DialogShortcut, DialogTitle, DialogTrigger } from "@ui-sdk/solid/dialog"
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/solid/segmented-control"
import { useShortcut } from "@ui-sdk/solid/shortcuts"
import { Dynamic } from "@solidjs/web"
import { createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { buildCommandItems, PAGE_LABELS, scopeLabel, SCOPES, type RowMeta, type Scope } from "./command-items.tsx"
import { WrapMark } from "./controls.tsx"
import { Family } from "./family.tsx"
import { t } from "./i18n.ts"
import { Clue, Next } from "./icons.tsx"
import { leaveWithGuard } from "./pages.ts"
import { openSettings } from "./settings-navigation.ts"
import { activeOf, focusCard, page, tabs } from "./tab-state.ts"
import { card as cardAtom } from "./card-view.ts"
import { agents, cards, hats, providers, stories } from "./library.ts"
import { narration as narrationAtom, play as playAtom } from "./play-choices.ts"
import { path } from "./reading-line.ts"
import { working } from "./turn-state.ts"

const EMPTY_BUILT = {
  meta: new Map<string, RowMeta>(),
  emptyData: [] as CommandData,
  fullData: [] as CommandData,
}

const itemKey = (entry: CommandData[number]) =>
  typeof entry === "string"
    ? entry
    : "type" in entry
      ? entry.type === "separator"
        ? "sep"
        : `grp:${entry.label}`
      : entry.value

const CmdRows = (props: { items: CommandData; meta: ReadonlyMap<string, RowMeta> }) => (
  <For each={props.items} keyed={itemKey}>
    {(entry) => {
      const group = () => {
        const e = entry()
        return typeof e !== "string" && "type" in e && e.type === "group" ? e : null
      }
      const sep = () => {
        const e = entry()
        return typeof e !== "string" && "type" in e && e.type === "separator"
      }
      const item = (): CommandDataItem | null => {
        const e = entry()
        if (typeof e === "string") return { value: e, label: e }
        return "type" in e ? null : e
      }
      return (
        <>
          <Show when={sep()}>
            <CommandSeparator class="cmd-sep" />
          </Show>
          <Show when={group()}>
            {(g) => (
              <CommandGroup>
                <CommandGroupLabel class="cmd-group-label">{g().label}</CommandGroupLabel>
                <CmdRows items={g().items} meta={props.meta} />
              </CommandGroup>
            )}
          </Show>
          <Show when={item()}>
            {(it) => {
              const m = () => props.meta.get(it().value)
              return (
                <CommandItem
                  class="cmd-item"
                  value={it().value}
                  label={it().label}
                  keywords={it().keywords}
                  disabled={it().disabled}
                  shortcut={it().shortcut}
                >
                  <Show when={m()?.glyph}>
                    {(g) => (
                      <CommandItemIcon class="cmd-icon">
                        <Family id={g()} />
                      </CommandItemIcon>
                    )}
                  </Show>
                  <Show when={!m()?.glyph && m()?.icon}>
                    {(ic) => (
                      <CommandItemIcon class="cmd-icon">
                        <Dynamic component={ic()} />
                      </CommandItemIcon>
                    )}
                  </Show>
                  <span class="cmd-label">
                    <CommandItemText>{it().label}</CommandItemText>
                  </span>
                  <Show when={m()?.wrap}>
                    <WrapMark />
                  </Show>
                  <Show when={m()?.meta}>{(text) => <span class="cmd-meta">{text()}</span>}</Show>
                  <Show when={m()?.active}>
                    <i class="cmd-dot" aria-hidden="true" />
                  </Show>
                  <Show when={it().shortcut}>
                    <CommandShortcut class="cmd-kbd" />
                  </Show>
                  <Show when={m()?.sub}>
                    <Next class="cmd-chevron" aria-hidden="true" />
                  </Show>
                </CommandItem>
              )
            }}
          </Show>
        </>
      )
    }}
  </For>
)

export const CommandPalette = (props: { onToggleSidebar?: () => void; sidebarFolded?: boolean }) => {
  const [isOpen, setIsOpen] = createSignal(false)
  const [pages, setPages] = createSignal<string[]>([])
  const [scope, setScope] = createSignal<Scope>("all")
  const cmd = createCommandController()
  const [shelf, lib, list, roles, hatList] = [read(cards), read(stories), read(providers), read(agents), read(hats)]
  const [play, narration] = [read(playAtom), read(narrationAtom)]
  const [busy, line, atCard, view, allTabs, pg] = [
    read(working),
    read(path),
    read(focusCard),
    read(cardAtom),
    read(tabs),
    read(page),
  ]

  let previousFocus: HTMLElement | null = null
  let navigated = false

  useShortcut(
    () => (!isOpen() && pg() !== "settings" ? "mod+," : null),
    () => leaveWithGuard(() => openSettings()),
  )
  useShortcut(
    () => (!isOpen() && props.onToggleSidebar && pg() !== "settings" ? "mod+b" : null),
    () => props.onToggleSidebar?.(),
  )

  const currentTab = () => activeOf(allTabs())
  const activeStory = () => {
    const t0 = currentTab()
    if (t0.story === null) return undefined
    const s = (lib()?.stories ?? []).find((row) => row.id === t0.story)
    return s && (t0.card === null || s.card === t0.card) ? s : undefined
  }
  const activeCid = () => currentTab().card ?? activeStory()?.card ?? atCard()

  const built = createMemo(() => {
    if (!isOpen()) return EMPTY_BUILT
    return buildCommandItems({
      scope: scope(),
      page: pg(),
      shelf: shelf(),
      allStories: lib()?.stories ?? [],
      providers: list(),
      hats: hatList(),
      roles: roles(),
      busy: busy(),
      lastNode: line().at(-1)?.id,
      cardView: view(),
      play: play(),
      narration: narration(),
      activeStory: activeStory(),
      cid: activeCid(),
      onToggleSidebar: props.onToggleSidebar,
      sidebarFolded: Boolean(props.sidebarFolded),
    })
  })

  const onAction = (value: string) => {
    const entry = built().meta.get(value)
    navigated = Boolean(entry?.navigates)
    setIsOpen(false)
    setPages([])
    setScope("all")
    entry?.run?.()
  }

  const crumbLabel = () => {
    const p = pages().at(-1)
    return !p ? "" : PAGE_LABELS[p] ? t(PAGE_LABELS[p]) : p
  }

  return (
    <Dialog
      open={isOpen()}
      onOpenChange={(next) => {
        if (next) {
          navigated = false
          const el = document.activeElement
          previousFocus = el instanceof HTMLElement && el !== document.body && !el.closest(".cmd-trigger") ? el : null
        } else {
          setPages([])
          setScope("all")
        }
        setIsOpen(next)
      }}
      onOpenChangeComplete={(openNow) => {
        if (openNow) return
        const target = previousFocus
        previousFocus = null
        if (!navigated && target && target.isConnected && !target.closest("[inert]")) target.focus()
      }}
    >
      <DialogTrigger shortcut="mod+k" class="cmd-trigger" aria-label={t("command.open")}>
        <Clue aria-hidden="true" />
        <DialogShortcut />
      </DialogTrigger>
      <DialogBackdrop class="cmd-backdrop" />
      <DialogContent class="cmd-dialog">
        <DialogTitle class="sr-only">{t("command.title")}</DialogTitle>
        <Command
          class="cmd-root"
          controller={cmd}
          items={built().fullData}
          emptyItems={built().emptyData}
          pages={pages()}
          onPagesChange={setPages}
          onAction={onAction}
        >
          <div class="cmd-head">
            <Clue aria-hidden="true" />
            <Show when={pages().length > 0}>
              <Button
                class="cmd-crumb"
                aria-label={t("command.backFrom", { page: crumbLabel() })}
                onClick={() => cmd.pop()}
              >
                {crumbLabel()}
              </Button>
            </Show>
            <CommandInput
              class="cmd-input"
              aria-label={t("command.search")}
              placeholder={pages().length ? t("command.searchSub") : t("command.placeholder")}
            />
          </div>
          <Show when={pages().length === 0}>
            <SegmentedControl
              class="cmd-scopes"
              aria-label={t("command.scopeLabel")}
              value={scope()}
              onValueChange={(v) => v && setScope(v)}
            >
              <For each={SCOPES} keyed={(x) => x}>
                {(s) => (
                  <SegmentedControlItem class="cmd-scope-item" value={s()} onMouseDown={(e) => e.preventDefault()}>
                    {scopeLabel(s())}
                  </SegmentedControlItem>
                )}
              </For>
            </SegmentedControl>
          </Show>
          <CommandEmpty class="cmd-empty">{t("command.empty")}</CommandEmpty>
          <CommandList class="cmd-list scroller">
            {(state) => <CmdRows items={state.items} meta={built().meta} />}
          </CommandList>
          <footer class="cmd-foot" aria-hidden="true">
            <span>
              <kbd>↑↓</kbd>
              {t("command.hintMove")}
            </span>
            <span>
              <kbd>↵</kbd>
              {t("command.hintRun")}
            </span>
            <span>
              <kbd>⎋</kbd>
              {pages().length > 0 ? t("command.hintBack") : t("command.hintClose")}
            </span>
          </footer>
        </Command>
      </DialogContent>
    </Dialog>
  )
}
