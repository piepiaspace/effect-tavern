// Desktop Command Palette (⌘K): @ui-sdk/solid/dialog + @ui-sdk/solid/command (items + emptyItems,
// fuzzy scoring with <CommandItemText>, nested sub-pages with Backspace/Esc pop, and scope filters).
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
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
import { Dynamic } from "@solidjs/web"
import { createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import { openImportCard } from "./cards.tsx"
import { buildCommandItems, PAGE_LABELS, scopeLabel, SCOPES, type RowMeta, type Scope } from "./command-items.tsx"
import { mainNotes, noteText, pairOf, withDefaultPair, withMainHat } from "./connections.ts"
import { WrapMark } from "./controls.tsx"
import { openPicker } from "./dialogs.tsx"
import { Family } from "./family.tsx"
import { chooseLocale, t, type LocalePick } from "./i18n.ts"
import { Clue, Next } from "./icons.tsx"
import { browse, editCard, open, openStory, toHome } from "./pages.ts"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { openSettings, type Section } from "./settings-navigation.ts"
import { activeOf, cards, focus, hats, page, path, providers, routing, stories, tabs, working } from "./store.ts"
import { add } from "./tabs.ts"
import { choose as chooseTheme, type Appearance } from "./theme.ts"
import { notify } from "./toast.ts"
import { putRouting } from "./wire.ts"

const CmdRows = (props: { items: CommandData; meta: ReadonlyMap<string, RowMeta> }) => (
  <For each={props.items}>
    {(entry) => {
      if (typeof entry !== "string" && "type" in entry) {
        return entry.type === "separator" ? (
          <CommandSeparator class="cmd-sep" />
        ) : (
          <CommandGroup>
            <CommandGroupLabel class="cmd-group-label">{entry.label}</CommandGroupLabel>
            <CmdRows items={entry.items} meta={props.meta} />
          </CommandGroup>
        )
      }
      const item: CommandDataItem = typeof entry === "string" ? { value: entry, label: entry } : entry
      const m = () => props.meta.get(item.value)
      return (
        <CommandItem
          class="cmd-item"
          value={item.value}
          label={item.label}
          keywords={item.keywords}
          disabled={item.disabled}
          shortcut={item.shortcut}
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
            <CommandItemText>{item.label}</CommandItemText>
          </span>
          <Show when={m()?.wrap}>
            <WrapMark />
          </Show>
          <Show when={m()?.meta}>{(text) => <span class="cmd-meta">{text()}</span>}</Show>
          <Show when={m()?.active}>
            <i class="cmd-dot" aria-hidden="true" />
          </Show>
          <Show when={item.shortcut}>
            <CommandShortcut class="cmd-kbd" />
          </Show>
          <Show when={m()?.sub}>
            <Next class="cmd-chevron" aria-hidden="true" />
          </Show>
        </CommandItem>
      )
    }}
  </For>
)

export const CommandPalette = (props: { onToggleSidebar?: () => void; sidebarFolded?: boolean }) => {
  const [isOpen, setIsOpen] = createSignal(false)
  const [pages, setPages] = createSignal<string[]>([])
  const [scope, setScope] = createSignal<Scope>("all")
  const cmd = createCommandController()
  const [shelf, lib, list, route, hatList] = [read(cards), read(stories), read(providers), read(routing), read(hats)]
  const [busy, line, atCard, allTabs, pg] = [read(working), read(path), read(focus), read(tabs), read(page)]

  onSettled(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.altKey || e.shiftKey || !(e.metaKey || e.ctrlKey)) return
      if (document.querySelector("dialog[open]")) return
      const key = e.key.toLowerCase()
      if (key === ",") {
        e.preventDefault()
        if (pg() !== "settings") openSettings()
      } else if (key === "b" && props.onToggleSidebar && pg() !== "settings") {
        e.preventDefault()
        props.onToggleSidebar()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  })

  const currentStory = () => {
    const active = activeOf(allTabs())
    return active.story !== null ? (lib()?.stories ?? []).find((s) => s.id === active.story) : undefined
  }
  const hasStoryContext = () => Boolean(currentStory() || (atCard() !== null && pg() !== "home"))
  const scopes = createMemo(() => (hasStoryContext() ? SCOPES : SCOPES.filter((id) => id !== "context")))
  const stepScope = (delta: -1 | 1) => {
    const s = scopes()
    const i = s.indexOf(scope())
    setScope(s[(i + delta + s.length) % s.length])
  }

  const built = createMemo(() =>
    buildCommandItems({
      scope: scope(),
      shelf: shelf(),
      allStories: lib()?.stories ?? [],
      providers: list(),
      hats: hatList(),
      route: route(),
      busy: busy(),
      hasLine: line().length > 0,
      hasStoryContext: hasStoryContext(),
      story: currentStory(),
      cid: currentStory()?.card ?? atCard(),
      hasToggleSidebar: Boolean(props.onToggleSidebar),
      sidebarFolded: Boolean(props.sidebarFolded),
    }),
  )

  const applyRoute = (edit: (r: ReturnType<typeof route>) => ReturnType<typeof route>) => {
    const before = mainNotes(list(), hatList(), route())
    const after = mainNotes(list(), hatList(), edit(route()))
    void putRouting(edit).then(
      () => {
        for (const n of after) if (!before.includes(n)) notify.info(noteText(n))
      },
      () => notify.error(t("common.saveFailed")),
    )
  }

  const onAction = (value: string) => {
    const done = () => (setIsOpen(false), setPages([]), setScope("all"))
    if (value.startsWith("model:")) return (applyRoute(withDefaultPair(pairOf(value.slice(6)))), done())
    if (value.startsWith("hat:")) return (applyRoute(withMainHat(value.slice(4) || undefined)), done())
    if (value.startsWith("theme:")) return (chooseTheme(value.slice(6) as Appearance), done())
    if (value.startsWith("lang:")) return (chooseLocale(value.slice(5) as LocalePick), done())
    if (value.startsWith("settings:")) return (openSettings(value.slice(9) as Section), done())
    if (value.startsWith("card:")) return (void browse(CardId.make(value.slice(5))), done())
    if (value.startsWith("story:")) return (void openStory(StoryId.make(Number(value.slice(6)))), done())
    done()
    switch (value) {
      case "ctx:persona":
        return openPicker()
      case "ctx:writing":
        return open("writing")
      case "ctx:timeline":
        return open("timeline")
      case "ctx:prompt-tree": {
        const last = line().at(-1)?.id
        const cid = currentStory()?.card ?? atCard()
        return last !== undefined
          ? previewFromPlay({ nodeId: last })
          : cid
            ? previewFromPlay({ cardId: cid })
            : undefined
      }
      case "ctx:inspect":
        return line().at(-1)?.id !== undefined ? open({ inspect: line().at(-1)!.id }) : undefined
      case "ctx:workshop":
        return (currentStory()?.card ?? atCard()) ? void editCard((currentStory()?.card ?? atCard())!) : undefined
      case "act:new-tab":
        return void add()
      case "act:home":
        return void toHome()
      case "act:workshop":
        return open("workshop")
      case "act:import-card":
        return openImportCard()
      case "act:sidebar":
        return props.onToggleSidebar?.()
      case "act:settings":
        return openSettings()
    }
  }

  const crumbLabel = () => {
    const p = pages().at(-1)
    return !p ? "" : PAGE_LABELS[p] ? t(PAGE_LABELS[p]).replace(/…$/, "") : p
  }

  return (
    <Dialog open={isOpen()} onOpenChange={(next) => (setIsOpen(next), !next && (setPages([]), setScope("all")))}>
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
              <button type="button" class="cmd-crumb" onClick={() => cmd.pop()}>
                {crumbLabel()}
              </button>
            </Show>
            <CommandInput
              class="cmd-input"
              aria-label={t("command.search")}
              placeholder={pages().length ? t("command.searchSub") : t("command.placeholder")}
              onKeyDown={(e) => {
                if (e.key !== "Tab" || pages().length > 0) return
                e.preventDefault()
                stepScope(e.shiftKey ? -1 : 1)
              }}
            />
          </div>
          <Show when={pages().length === 0}>
            <div class="cmd-scopes" role="group" aria-label={t("command.scopeLabel")}>
              <For each={scopes()} keyed={(x) => x}>
                {(s) => (
                  <button
                    type="button"
                    aria-pressed={scope() === s() ? "true" : "false"}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setScope(s())}
                  >
                    {scopeLabel(s())}
                  </button>
                )}
              </For>
            </div>
          </Show>
          <CommandEmpty class="cmd-empty">{t("command.empty")}</CommandEmpty>
          <CommandList class="cmd-list scroller">
            {(state) => <CmdRows items={state.items} meta={built().meta} />}
          </CommandList>
          <footer class="cmd-foot" aria-hidden="true">
            <span>
              <kbd>↑↓</kbd> {t("command.hintMove")}
            </span>
            <span>
              <kbd>↵</kbd> {t("command.hintRun")}
            </span>
            <span>
              <kbd>⎋</kbd> {pages().length ? t("command.hintBack") : t("command.hintClose")}
            </span>
          </footer>
        </Command>
      </DialogContent>
    </Dialog>
  )
}
