import type { CommandData, CommandDataItem } from "@ui-sdk/solid/command"
import type { JSX } from "@solidjs/web"
import { hatOptions, modelOptions, pairKey } from "./connections.ts"
import { BrandGlyph } from "./home.tsx"
import { localePick, t, type Key } from "./i18n.ts"
import {
  Card as CardGlyph,
  Chat,
  Import,
  Model,
  Moon,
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
import type { Section } from "./settings-navigation.ts"
import { cardTitle, characterCards, isFreeChat, type cards, type routing, type StoryRow } from "./store.ts"
import { pick as themePick } from "./theme.ts"
import type { CardId } from "@effect-tavern/runtime/src/ids.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"

export type Scope = "all" | "context" | "actions" | "stories" | "cards" | "settings"
export type IconFn = (p: JSX.SvgSVGAttributes<SVGSVGElement>) => JSX.Element
export interface RowMeta {
  icon?: IconFn
  glyph?: string
  meta?: string
  active?: boolean
  wrap?: boolean
  sub?: boolean
}

export const SCOPES: readonly Scope[] = ["all", "context", "actions", "stories", "cards", "settings"]
export const scopeLabel = (s: Scope): string => {
  switch (s) {
    case "all":
      return t("command.scopeAll")
    case "context":
      return t("command.scopeContext")
    case "actions":
      return t("command.scopeActions")
    case "stories":
      return t("command.scopeStories")
    case "cards":
      return t("command.scopeCards")
    case "settings":
      return t("command.scopeSettings")
  }
}

export const PAGE_LABELS: Record<string, Key> = {
  "ctx:model": "command.switchModel",
  "ctx:hat": "command.switchTemplate",
  "act:theme": "command.changeTheme",
  "act:language": "command.changeLanguage",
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

export interface BuildInput {
  scope: Scope
  shelf: ReturnType<typeof cards>
  allStories: readonly StoryRow[]
  providers: readonly Provider[]
  hats: readonly Hat[]
  route: ReturnType<typeof routing>
  busy: boolean
  hasLine: boolean
  hasStoryContext: boolean
  story: StoryRow | undefined
  cid: CardId | null
  hasToggleSidebar: boolean
  sidebarFolded: boolean
}

export const buildCommandItems = (input: BuildInput) => {
  const meta = new Map<string, RowMeta>()
  const put = (value: string, m: RowMeta, item: Omit<CommandDataItem, "value">): CommandDataItem => (
    meta.set(value, m),
    { value, ...item }
  )
  const models = modelOptions(input.providers)
  const hats = hatOptions(input.hats)
  const curModelKey = input.route.default ? pairKey(input.route.default) : ""
  const curHat = input.route.hat ?? ""

  const modelSubItems = models.map((o) =>
    put(
      `model:${o.value}`,
      { glyph: o.glyph, active: o.value === curModelKey },
      { label: o.label, keywords: [o.value] },
    ),
  )
  const hatSubItems = [
    put("hat:", { icon: Template, active: curHat === "" }, { label: t("settings.noHat"), keywords: ["none", "clear"] }),
    ...hats.map((o) =>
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
  if (input.hasStoryContext) {
    contextItems.push(
      put(
        "ctx:model",
        { icon: Model, sub: true, meta: models.find((o) => o.value === curModelKey)?.label },
        {
          label: t("command.switchModel"),
          keywords: ["model", "routing", "llm"],
          disabled: input.busy || modelSubItems.length === 0,
          items: modelSubItems,
        },
      ),
      put(
        "ctx:hat",
        { icon: Template, sub: true, meta: hats.find((o) => o.value === curHat)?.label },
        {
          label: t("command.switchTemplate"),
          keywords: ["template", "hat", "prompt"],
          disabled: input.busy,
          items: hatSubItems,
        },
      ),
      put(
        "ctx:persona",
        { icon: User },
        { label: t("command.switchPersona"), keywords: ["persona"], disabled: input.busy },
      ),
      put("ctx:writing", { icon: Write }, { label: t("command.switchWriting"), keywords: ["writing", "pack"] }),
    )
    if (input.story) {
      contextItems.push(
        put("ctx:timeline", { icon: Tree }, { label: t("common.timeline"), keywords: ["timeline", "branch"] }),
        put(
          "ctx:prompt-tree",
          { icon: Stack },
          { label: t("promptTree.title"), keywords: ["prompt", "tree", "preview"] },
        ),
      )
      if (input.hasLine) {
        contextItems.push(
          put("ctx:inspect", { icon: Probe }, { label: t("side.inspector"), keywords: ["inspect", "probe"] }),
        )
      }
    }
    if (input.cid && !isFreeChat(input.cid, input.shelf)) {
      contextItems.push(
        put("ctx:workshop", { icon: Workshop }, { label: t("side.workshop"), keywords: ["workshop", "edit"] }),
      )
    }
  }

  const storyItems = [...input.allStories]
    .sort((a, b) => b.updated - a.updated)
    .map((s) => {
      const cTitle = cardTitle(input.shelf.find((c) => c.id === s.card) ?? s.card, input.shelf)
      return put(
        `story:${s.id}`,
        { icon: Chat, meta: cTitle, active: input.story?.id === s.id },
        { label: s.title ?? t("stories.newStory"), keywords: [cTitle, String(s.id)] },
      )
    })
  const cardItems = characterCards(input.shelf).map((c) =>
    put(
      `card:${c.id}`,
      { icon: CardGlyph, active: input.cid === c.id },
      { label: cardTitle(c, input.shelf), keywords: [c.id] },
    ),
  )
  const actionItems: CommandDataItem[] = [
    put("act:new-tab", { icon: Plus }, { label: t("side.newTab"), keywords: ["tab", "new"] }),
    put("act:home", { icon: BrandGlyph }, { label: t("command.goHome"), keywords: ["home", "start"] }),
    put("act:workshop", { icon: Workshop }, { label: t("side.workshop"), keywords: ["create", "card", "workshop"] }),
    put("act:import-card", { icon: Import }, { label: t("common.import"), keywords: ["import", "yaml", "card"] }),
    ...(input.hasToggleSidebar
      ? [
          put(
            "act:sidebar",
            { icon: SidebarGlyph },
            {
              label: input.sidebarFolded ? t("side.expand") : t("side.collapse"),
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

  const groups: Record<Exclude<Scope, "all">, CommandData> = {
    context: contextItems.length ? [{ type: "group", label: t("command.groupContext"), items: contextItems }] : [],
    actions: [{ type: "group", label: t("command.groupActions"), items: actionItems }],
    stories: storyItems.length ? [{ type: "group", label: t("command.groupStories"), items: storyItems }] : [],
    cards: cardItems.length ? [{ type: "group", label: t("command.groupCards"), items: cardItems }] : [],
    settings: [{ type: "group", label: t("command.groupSettings"), items: settingItems }],
  }
  const emptyData: CommandData =
    input.scope !== "all"
      ? groups[input.scope]
      : [
          ...groups.context,
          ...(storyItems.length
            ? [{ type: "group" as const, label: t("command.groupRecent"), items: storyItems.slice(0, 3) }]
            : []),
          {
            type: "group",
            label: t("command.groupActions"),
            items: actionItems.filter((a) => a.value !== "act:language"),
          },
        ]
  const fullData: CommandData =
    input.scope !== "all"
      ? groups[input.scope]
      : [...groups.context, ...groups.actions, ...groups.settings, ...groups.cards, ...groups.stories]
  return { meta, emptyData, fullData }
}
