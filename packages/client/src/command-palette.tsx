// Desktop Command Palette (⌘K): @ui-sdk/solid/dialog + @ui-sdk/solid/command (items + emptyItems,
// fuzzy scoring with <CommandItemText>, nested sub-pages with Backspace/Esc pop, and native mod+k trigger).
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
import { Dynamic, type JSX } from "@solidjs/web"
import { createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import { openImportCard } from "./cards.tsx"
import {
  hatOptions,
  mainNotes,
  modelOptions,
  noteText,
  pairKey,
  pairOf,
  withDefaultPair,
  withMainHat,
} from "./connections.ts"
import { WrapMark } from "./controls.tsx"
import { openPicker } from "./dialogs.tsx"
import { Family } from "./family.tsx"
import { BrandGlyph } from "./home.tsx"
import { chooseLocale, localePick, t, type Key, type LocalePick } from "./i18n.ts"
import {
  Card as CardGlyph,
  Chat,
  Clue,
  Import,
  Model,
  Moon,
  Next,
  Package,
  Plugs,
  Plus,
  Probe,
  Settings as SettingsGlyph,
  Shade,
  Sidebar as SidebarGlyph,
  Sliders,
  Stack,
  Sun,
  Template,
  Tree,
  User,
  Workshop,
  Write,
} from "./icons.tsx"
import { browse, editCard, open, openStory, toHome } from "./pages.ts"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { openSettings, type Section } from "./settings-navigation.ts"
import {
  activeOf,
  cards,
  cardTitle,
  characterCards,
  focus,
  hats,
  isFreeChat,
  page,
  path,
  providers,
  routing,
  stories,
  tabs,
  working,
} from "./store.ts"
import { add } from "./tabs.ts"
import { choose as chooseTheme, pick as themePick, type Appearance } from "./theme.ts"
import { notify } from "./toast.ts"
import { putRouting } from "./wire.ts"

type IconFn = (p: JSX.SvgSVGAttributes<SVGSVGElement>) => JSX.Element
interface RowMeta {
  icon?: IconFn
  glyph?: string
  meta?: string
  active?: boolean
  wrap?: boolean
  sub?: boolean
}

const SECTION_META: readonly { id: Section; label: Key; icon: IconFn; keywords: readonly string[] }[] = [
  { id: "providers", label: "settings.providers", icon: Plugs, keywords: ["provider", "api", "key", "url"] },
  { id: "routing", label: "settings.routing", icon: Model, keywords: ["routing", "model", "default"] },
  { id: "templates", label: "settings.templates", icon: Template, keywords: ["template", "hat", "prompt"] },
  { id: "personas", label: "settings.personas", icon: User, keywords: ["persona", "profile"] },
  { id: "packs", label: "settings.packs", icon: Package, keywords: ["pack", "writing", "polish"] },
  { id: "cards", label: "settings.cards", icon: CardGlyph, keywords: ["cards", "library", "import"] },
  { id: "appearance", label: "settings.appearance", icon: Shade, keywords: ["appearance", "theme", "font"] },
  { id: "general", label: "settings.general", icon: Sliders, keywords: ["general", "language", "update"] },
]

const PAGE_LABELS: Record<string, Key> = {
  "ctx:model": "command.switchModel",
  "ctx:hat": "command.switchTemplate",
  "act:theme": "command.changeTheme",
  "act:language": "command.changeLanguage",
}

const CmdRows = (props: { items: CommandData; meta: ReadonlyMap<string, RowMeta> }) => (
  <For each={props.items}>
    {(entry) => {
      if (typeof entry !== "string" && "type" in entry) {
        if (entry.type === "separator") return <CommandSeparator class="cmd-sep" />
        return (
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
  const modelChoices = createMemo(() => modelOptions(list()))
  const hatChoices = createMemo(() => hatOptions(hatList()))

  const built = createMemo(() => {
    const meta = new Map<string, RowMeta>()
    const put = (value: string, m: RowMeta, item: Omit<CommandDataItem, "value">): CommandDataItem => (
      meta.set(value, m),
      { value, ...item }
    )
    const curModelKey = route().default ? pairKey(route().default!) : ""
    const curHat = route().hat ?? ""
    const story = currentStory()
    const cid = story?.card ?? atCard()

    const modelSubItems = modelChoices().map((o) =>
      put(
        `model:${o.value}`,
        { glyph: o.glyph, active: o.value === curModelKey },
        { label: o.label, keywords: [o.value] },
      ),
    )
    const hatSubItems = [
      put(
        "hat:",
        { icon: Template, active: curHat === "" },
        { label: t("settings.noHat"), keywords: ["none", "clear"] },
      ),
      ...hatChoices().map((o) =>
        put(
          `hat:${o.value}`,
          { icon: Template, active: o.value === curHat, wrap: o.wrap },
          { label: o.label, keywords: [o.value] },
        ),
      ),
    ]
    const themeSubItems = (
      [
        ["system", "side.themeSystem", Shade],
        ["light", "side.themeLight", Sun],
        ["dark", "side.themeDark", Moon],
      ] as const
    ).map(([id, key, icon]) =>
      put(`theme:${id}`, { icon, active: themePick() === id }, { label: t(key), keywords: [id, "theme"] }),
    )
    const langSubItems = (
      [
        ["system", "general.languageSystem"],
        ["zh-CN", "general.languageZh"],
        ["en", "general.languageEn"],
      ] as const
    ).map(([id, key]) =>
      put(`lang:${id}`, { icon: Sliders, active: localePick() === id }, { label: t(key), keywords: [id, "language"] }),
    )

    const contextItems: CommandDataItem[] = []
    if (hasStoryContext()) {
      contextItems.push(
        put(
          "ctx:model",
          { icon: Model, sub: true, meta: modelChoices().find((o) => o.value === curModelKey)?.label },
          {
            label: t("command.switchModel"),
            keywords: ["model", "routing", "llm"],
            disabled: busy() || modelSubItems.length === 0,
            items: modelSubItems,
          },
        ),
        put(
          "ctx:hat",
          { icon: Template, sub: true, meta: hatChoices().find((o) => o.value === curHat)?.label },
          {
            label: t("command.switchTemplate"),
            keywords: ["template", "hat", "prompt"],
            disabled: busy(),
            items: hatSubItems,
          },
        ),
        put(
          "ctx:persona",
          { icon: User },
          { label: t("command.switchPersona"), keywords: ["persona"], disabled: busy() },
        ),
        put("ctx:writing", { icon: Write }, { label: t("command.switchWriting"), keywords: ["writing", "pack"] }),
      )
      if (story) {
        contextItems.push(
          put("ctx:timeline", { icon: Tree }, { label: t("common.timeline"), keywords: ["timeline", "branch"] }),
          put(
            "ctx:prompt-tree",
            { icon: Stack },
            { label: t("promptTree.title"), keywords: ["prompt", "tree", "preview"] },
          ),
        )
        if (line().length > 0) {
          contextItems.push(
            put("ctx:inspect", { icon: Probe }, { label: t("side.inspector"), keywords: ["inspect", "probe"] }),
          )
        }
      }
      if (cid && !isFreeChat(cid, shelf())) {
        contextItems.push(
          put("ctx:workshop", { icon: Workshop }, { label: t("side.workshop"), keywords: ["workshop", "edit"] }),
        )
      }
    }

    const storyItems = [...(lib()?.stories ?? [])]
      .sort((a, b) => b.updated - a.updated)
      .map((s) => {
        const cTitle = cardTitle(shelf().find((c) => c.id === s.card) ?? s.card, shelf())
        return put(
          `story:${s.id}`,
          { icon: Chat, meta: cTitle, active: story?.id === s.id },
          { label: s.title ?? t("stories.newStory"), keywords: [cTitle, String(s.id)] },
        )
      })
    const cardItems = characterCards(shelf()).map((c) =>
      put(
        `card:${c.id}`,
        { icon: CardGlyph, active: cid === c.id },
        { label: cardTitle(c, shelf()), keywords: [c.id] },
      ),
    )

    const actionItems: CommandDataItem[] = [
      put("act:new-tab", { icon: Plus }, { label: t("side.newTab"), keywords: ["tab", "new"] }),
      put("act:home", { icon: BrandGlyph }, { label: t("command.goHome"), keywords: ["home", "start"] }),
      put("act:workshop", { icon: Workshop }, { label: t("side.workshop"), keywords: ["create", "card", "workshop"] }),
      put("act:import-card", { icon: Import }, { label: t("common.import"), keywords: ["import", "yaml", "card"] }),
      ...(props.onToggleSidebar
        ? [
            put(
              "act:sidebar",
              { icon: SidebarGlyph },
              {
                label: props.sidebarFolded ? t("side.expand") : t("side.collapse"),
                keywords: ["sidebar", "toggle", "fold"],
                shortcut: "mod+b",
              },
            ),
          ]
        : []),
      put(
        "act:theme",
        { icon: Shade, sub: true },
        { label: t("command.changeTheme"), keywords: ["theme", "dark", "light"], items: themeSubItems },
      ),
      put(
        "act:language",
        { icon: Sliders, sub: true },
        { label: t("command.changeLanguage"), keywords: ["language", "locale"], items: langSubItems },
      ),
      put(
        "act:settings",
        { icon: SettingsGlyph },
        { label: t("command.openSettings"), keywords: ["settings", "preferences"], shortcut: "mod+," },
      ),
    ]

    const settingItems = SECTION_META.map((s) =>
      put(`settings:${s.id}`, { icon: s.icon }, { label: t(s.label), keywords: [...s.keywords, "settings"] }),
    )

    const emptyData: CommandData = [
      ...(contextItems.length
        ? [{ type: "group" as const, label: t("command.groupContext"), items: contextItems }]
        : []),
      ...(storyItems.length
        ? [{ type: "group" as const, label: t("command.groupRecent"), items: storyItems.slice(0, 3) }]
        : []),
      { type: "group", label: t("command.groupActions"), items: actionItems.filter((a) => a.value !== "act:language") },
    ]
    const fullData: CommandData = [
      ...(contextItems.length
        ? [{ type: "group" as const, label: t("command.groupContext"), items: contextItems }]
        : []),
      { type: "group", label: t("command.groupActions"), items: actionItems },
      { type: "group", label: t("command.groupSettings"), items: settingItems },
      ...(cardItems.length ? [{ type: "group" as const, label: t("command.groupCards"), items: cardItems }] : []),
      ...(storyItems.length ? [{ type: "group" as const, label: t("command.groupStories"), items: storyItems }] : []),
    ]
    return { meta, emptyData, fullData }
  })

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
    const done = () => (setIsOpen(false), setPages([]))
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
    <Dialog open={isOpen()} onOpenChange={(next) => (setIsOpen(next), !next && setPages([]))}>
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
            />
          </div>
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
