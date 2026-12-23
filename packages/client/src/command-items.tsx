import type { ChatSettingsPatch } from "@effect-tavern/runtime/src/chat.ts"
import { registry } from "./atom.ts"
import { activeOf, tabs } from "./tab-state.ts"
import * as chat from "./chat-state.ts"
import { draftSettings, setDraftSettings } from "./chat-lines.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import type { CardId, HatId } from "@effect-tavern/runtime/src/ids.ts"
import type { CommandData, CommandDataItem } from "@ui-sdk/solid/command"
import type { JSX } from "@solidjs/web"
import { openImportCard } from "./cards.tsx"
import {
  HAT_NONE,
  hatOptions,
  modelOptions,
  pairKey,
  pairOf,
  stageHatValue,
  withDefaultPair,
  withMainHat,
  withStageHat,
  withStagePair,
} from "./connections.ts"
import { openPicker } from "./dialogs.tsx"
import { BrandGlyph } from "./home.tsx"
import { chooseLocale, localePick, t, type Key } from "./i18n.ts"
import {
  Bot,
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
import { browse, editCard, leaveWithGuard, open, openStory, toHome } from "./pages.ts"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { openSettings, type Section } from "./settings-navigation.ts"
import { canPickPersona } from "./stories.ts"
import { cardTitle, nameTable, type cards, type routing } from "./library.ts"
import type { CardView, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import type { Id } from "./turn-state.ts"
import type { Page } from "./tab-state.ts"
import { add } from "./tabs.ts"
import { choose as chooseTheme, pick as themePick } from "./theme.ts"
import { notify } from "./toast.ts"
import { narrationMode, policyWith, saveStoryPolicy, storyPolicy } from "./policy-fields.tsx"
import { putRouting } from "./wire.ts"

export type Scope = "all" | "context" | "actions" | "stories" | "cards" | "settings"
export type IconFn = (p: JSX.SvgSVGAttributes<SVGSVGElement>) => JSX.Element
export interface RowMeta {
  icon?: IconFn
  glyph?: string
  meta?: string
  active?: boolean
  wrap?: boolean
  sub?: boolean
  navigates?: boolean
  run?: () => void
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

const words = (s: string) => s.split(/\s+/)

export interface BuildInput {
  scope: Scope
  page: Page
  shelf: ReturnType<typeof cards>
  allStories: readonly StoryRow[]
  providers: readonly Provider[]
  hats: readonly Hat[]
  route: ReturnType<typeof routing>
  busy: boolean
  lastNode: Id | undefined
  cardView: CardView | null
  activeStory: StoryRow | undefined
  cid: CardId | null
  onToggleSidebar?: () => void
  sidebarFolded: boolean
}

const nav = (go: () => void) => () => leaveWithGuard(go)
const navAsync = (go: () => Promise<unknown>) => () =>
  leaveWithGuard(() => void go().catch(() => notify.error(t("common.actionFailed"))))

export const buildCommandItems = (input: BuildInput) => {
  const meta = new Map<string, RowMeta>()
  const put = (value: string, m: RowMeta, item: Omit<CommandDataItem, "value">): CommandDataItem => (
    meta.set(value, m),
    { value, ...item }
  )
  const tab = input.page === "chat" ? activeOf(registry.get(tabs)) : undefined
  const held = registry.get(chat.held)
  const local =
    tab?.chat === "draft"
      ? registry.get(draftSettings)[tab.id]
      : tab && held?.id === tab.chat
        ? held.settings
        : undefined
  const patch = (settings: ChatSettingsPatch) => {
    if (tab?.chat === "draft") setDraftSettings(tab.id, settings)
    else if (tab && held && held.id === tab.chat)
      void chat.change(held.id, { settings }).catch(() => notify.error(t("chat.changeFailed")))
  }
  const byStage = !!input.route.stages
  const models = modelOptions(input.providers, nameTable().names)
  const hats = hatOptions(input.hats)
  const curPair = tab
    ? (local?.model ?? input.route.default)
    : byStage
      ? (input.route.stages?.narrate ?? input.route.default)
      : input.route.default
  const curModelKey = curPair ? pairKey(curPair) : ""
  const curHat = tab
    ? (local?.hat ?? "")
    : byStage
      ? (stageHatValue(input.route, "narrate") ?? "")
      : (input.route.hat ?? "")
  const story = !tab && input.activeStory?.card === input.cid ? input.activeStory : undefined
  const policy = story && storyPolicy(story.id, story.policy)
  const narration = narrationMode(input.cardView?.pipeline, policy)
  const agent = tab ? local?.mode === "agent" : !!story && narration === "agent"
  const narrationOff = !!story && narration === "off"
  const failed = () => notify.error(t("common.saveFailed"))
  const applyRoute = (edit: Parameters<typeof putRouting>[0]) => void putRouting(edit).catch(failed)
  const pickModel = (key: string) => () =>
    tab
      ? patch({ model: pairOf(key) })
      : applyRoute(byStage ? withStagePair("narrate", pairOf(key)) : withDefaultPair(pairOf(key)))
  const pickHat = (id: HatId | "") => () =>
    tab
      ? patch({ hat: id || null })
      : applyRoute(byStage ? withStageHat("narrate", id || HAT_NONE) : withMainHat(id || undefined))

  const kwRouting = words(t("command.kwRouting"))
  const kwTemplates = words(t("command.kwTemplates"))
  const kwAppearance = words(t("command.kwAppearance"))
  const kwGeneral = words(t("command.kwGeneral"))

  const modelSubItems = models.map((o) =>
    put(
      `model:${o.value}`,
      { glyph: o.glyph, meta: o.detail, active: o.value === curModelKey, run: pickModel(o.value) },
      { label: o.label, keywords: [o.value, o.provider?.name ?? "", ...kwRouting], disabled: input.busy },
    ),
  )
  const hatSubItems = [
    put(
      "hat:",
      { icon: Template, active: curHat === "" || curHat === HAT_NONE, run: pickHat("") },
      { label: t("settings.noHat"), keywords: kwTemplates, disabled: input.busy },
    ),
    ...hats.map((o) =>
      put(
        `hat:${o.value}`,
        { icon: Template, active: o.value === curHat, wrap: o.wrap, run: pickHat(o.value) },
        { label: o.label, keywords: [o.value, ...kwTemplates], disabled: input.busy },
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
    put(
      `theme:${id}`,
      { icon, active: themePick() === id, run: () => chooseTheme(id) },
      { label: t(key), keywords: [id, ...kwAppearance] },
    ),
  )
  const langSubItems = (
    [
      ["system", "general.languageSystem"],
      ["zh-CN", "general.languageZh"],
      ["en", "general.languageEn"],
    ] as const
  ).map(([id, key]) =>
    put(
      `lang:${id}`,
      { icon: Sliders, active: localePick() === id, run: () => chooseLocale(id) },
      { label: t(key), keywords: [id, ...kwGeneral] },
    ),
  )

  const onSettings = input.page === "settings"
  const onWorkshopIndex = input.page === "workshop"
  const inPlayContext = !onSettings && !onWorkshopIndex && Boolean(input.activeStory || input.cid)
  const storyMatchesCard = Boolean(input.activeStory && input.activeStory.card === input.cid)

  const contextItems: CommandDataItem[] = [
    put(
      "ctx:model",
      { icon: Model, sub: true, meta: models.find((o) => o.value === curModelKey)?.label },
      {
        label: t("command.switchModel"),
        keywords: kwRouting,
        disabled: input.busy || modelSubItems.length === 0,
        items: modelSubItems,
      },
    ),
    ...(agent
      ? []
      : [
          put(
            "ctx:hat",
            { icon: Template, sub: true, meta: hats.find((o) => o.value === curHat)?.label },
            {
              label: t("command.switchTemplate"),
              keywords: kwTemplates,
              disabled: input.busy || narrationOff,
              items: hatSubItems,
            },
          ),
        ]),
  ]
  if (inPlayContext && story) {
    for (const next of ["direct", "agent"] as const) {
      if (next === narration) continue
      contextItems.push(
        put(
          `ctx:narrate:${next}`,
          {
            icon: next === "direct" ? Write : Bot,
            run: () => {
              const updated = policyWith(policy, "narrate", next, input.cardView?.pipeline)
              void saveStoryPolicy(story.id, updated ?? null).then((ok) => {
                if (!ok) failed()
              })
            },
          },
          { label: `${t("policy.narrate")} · ${t(`policy.${next}`)}`, disabled: input.busy },
        ),
      )
    }
  }
  if (inPlayContext) {
    if (canPickPersona(input.cardView, input.cid)) {
      contextItems.push(
        put(
          "ctx:persona",
          { icon: User, run: () => openPicker() },
          { label: t("command.switchPersona"), keywords: words(t("command.kwPersonas")), disabled: input.busy },
        ),
      )
    }
    contextItems.push(
      put(
        "ctx:writing",
        { icon: Write, navigates: true, run: nav(() => open("writing")) },
        { label: t("command.switchWriting"), keywords: words(t("command.kwPacks")) },
      ),
    )
    if (storyMatchesCard) {
      contextItems.push(
        put(
          "ctx:timeline",
          { icon: Tree, navigates: true, run: nav(() => open("timeline")) },
          { label: t("common.timeline"), keywords: words(t("command.kwTimeline")) },
        ),
        put(
          "ctx:prompt-tree",
          {
            icon: Stack,
            navigates: true,
            run: nav(() =>
              input.lastNode !== undefined
                ? previewFromPlay({ nodeId: input.lastNode })
                : input.cid
                  ? previewFromPlay({ cardId: input.cid })
                  : undefined,
            ),
          },
          { label: t("promptTree.title"), keywords: words(t("command.kwPromptTree")) },
        ),
      )
      if (input.lastNode !== undefined) {
        const nodeId = input.lastNode
        contextItems.push(
          put(
            "ctx:inspect",
            { icon: Probe, navigates: true, run: nav(() => open({ inspect: nodeId })) },
            { label: t("side.inspector"), keywords: words(t("command.kwInspect")) },
          ),
        )
      }
    }
    if (input.cid) {
      const targetCard = input.cid
      contextItems.push(
        put(
          "ctx:workshop",
          { icon: Workshop, navigates: true, run: navAsync(() => editCard(targetCard)) },
          { label: t("command.editCard"), keywords: words(t("command.kwWorkshop")) },
        ),
      )
    }
  }

  const storyItems = [...input.allStories]
    .sort((a, b) => b.updated - a.updated)
    .map((s) => {
      const cTitle = cardTitle(input.shelf.find((c) => c.id === s.card) ?? s.card)
      const label = s.title ?? t("stories.newStory")
      const metaText = s.title ? cTitle : s.turns > 0 ? `${cTitle} · ${t("common.turnN", { n: s.turns })}` : cTitle
      return put(
        `story:${s.id}`,
        {
          icon: Chat,
          meta: metaText,
          active: input.activeStory?.id === s.id,
          navigates: true,
          run: navAsync(() => openStory(s.id)),
        },
        { label, keywords: [cTitle, s.last?.text ?? "", String(s.id)] },
      )
    })
  const kwCards = words(t("command.kwCards"))
  const cardItems = input.shelf.map((c) =>
    put(
      `card:${c.id}`,
      { icon: CardGlyph, active: input.cid === c.id, navigates: true, run: navAsync(() => browse(c.id)) },
      { label: c.title, keywords: [c.id, ...kwCards] },
    ),
  )
  const actionItems: CommandDataItem[] = [
    put(
      "act:new-tab",
      { icon: Plus, navigates: true, run: navAsync(() => add()) },
      { label: t("side.newTab"), keywords: words(t("command.kwTab")) },
    ),
    put(
      "act:home",
      { icon: BrandGlyph, navigates: true, run: navAsync(() => toHome()) },
      { label: t("command.goHome"), keywords: words(t("command.kwHome")) },
    ),
    put(
      "act:workshop",
      { icon: Workshop, navigates: true, run: nav(() => open("workshop")) },
      { label: t("side.workshop"), keywords: words(t("command.kwWorkshop")) },
    ),
    put(
      "act:import-card",
      { icon: Import, run: () => openImportCard() },
      { label: t("common.import"), keywords: kwCards },
    ),
    ...(input.onToggleSidebar && !onSettings
      ? [
          put(
            "act:sidebar",
            { icon: SidebarGlyph, run: () => input.onToggleSidebar?.() },
            {
              label: input.sidebarFolded ? t("side.expand") : t("side.collapse"),
              keywords: words(t("command.kwSidebar")),
              shortcut: "mod+b",
            },
          ),
        ]
      : []),
    put(
      "act:theme",
      { icon: Shade, sub: true },
      { label: t("command.changeTheme"), keywords: kwAppearance, items: themeSubItems },
    ),
    put(
      "act:language",
      { icon: Sliders, sub: true },
      { label: t("command.changeLanguage"), keywords: kwGeneral, items: langSubItems },
    ),
    ...(!onSettings
      ? [
          put(
            "act:settings",
            { icon: SettingsGlyph, navigates: true, run: nav(() => openSettings()) },
            { label: t("command.openSettings"), keywords: kwGeneral, shortcut: "mod+," },
          ),
        ]
      : []),
  ]
  const settingSections: readonly [Section, Key, IconFn, string[]][] = [
    ["providers", "settings.providers", Plugs, words(t("command.kwProviders"))],
    ["routing", "settings.routing", Model, kwRouting],
    ["templates", "settings.templates", Template, kwTemplates],
    ["personas", "settings.personas", User, words(t("command.kwPersonas"))],
    ["packs", "settings.packs", Package, words(t("command.kwPacks"))],
    ["cards", "settings.cards", CardGlyph, kwCards],
    ["appearance", "settings.appearance", Shade, kwAppearance],
    ["general", "settings.general", Sliders, kwGeneral],
  ]
  const settingItems = settingSections.map(([id, label, icon, keywords]) =>
    put(`settings:${id}`, { icon, navigates: true, run: nav(() => openSettings(id)) }, { label: t(label), keywords }),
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
  const directModels: CommandData = modelSubItems.length
    ? [{ type: "group", label: t("settings.mainModel"), items: modelSubItems }]
    : []
  const directHats: CommandData =
    !agent && !narrationOff && hats.length
      ? [{ type: "group", label: t("settings.templates"), items: hatSubItems.slice(1) }]
      : []
  const fullData: CommandData =
    input.scope !== "all"
      ? groups[input.scope]
      : [
          ...groups.context,
          ...directModels,
          ...directHats,
          ...groups.actions,
          ...groups.settings,
          ...groups.cards,
          ...groups.stories,
        ]
  return { meta, emptyData, fullData }
}
