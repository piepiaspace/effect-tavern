import { Dynamic, type JSX } from "@solidjs/web"
import { For } from "solid-js"
import { BrandMark, BrandWordmark } from "./brand-lockup.tsx"
import {
  Back,
  Card as CardIcon,
  Model,
  Next,
  Package,
  Palette,
  Plugs,
  Sliders,
  Template,
  Tool,
  User,
} from "./icons.tsx"
import { type Key, t } from "./i18n.ts"
import { SECTION_GROUPS, type Section } from "./settings-navigation.ts"
import { hasAvailableUpdate } from "./updater.ts"

const SECTION_META: Record<Section, [Key, (p: JSX.SvgSVGAttributes<SVGSVGElement>) => JSX.Element]> = {
  providers: ["settings.providers", Plugs],
  routing: ["settings.routing", Model],
  templates: ["settings.templates", Template],
  mcp: ["settings.mcp", Tool],
  personas: ["settings.personas", User],
  packs: ["settings.packs", Package],
  cards: ["settings.cards", CardIcon],
  appearance: ["settings.appearance", Palette],
  general: ["settings.general", Sliders],
}

export const SettingsNav = (props: {
  at: Section
  activePane: "nav" | "list" | "detail"
  backToNav: boolean
  onPick: (s: Section) => void
  onBack: () => void
}) => {
  const title = () => (props.activePane === "nav" ? t("common.settings") : t(SECTION_META[props.at][0]))
  return (
    <>
      <header class="phone-bar">
        <button
          type="button"
          class="icon"
          aria-label={props.backToNav ? t("common.settings") : t("settings.close")}
          onClick={() => props.onBack()}
        >
          <Back />
        </button>
        <span class="flex-1 min-w-0 text-heading font-semibold truncate">{title()}</span>
      </header>
      <nav class="nav-card" aria-label={t("common.settings")}>
        {/* Back on the desktop is in .shell-top above the canvas */}
        <div class="nav-title hidden min-[72rem]:flex items-center gap-1 min-h-[var(--control)] pl-3">
          <h1 class="text-title font-[650]">{t("common.settings")}</h1>
        </div>
        <div class="nav-groups flex flex-col gap-3 min-[72rem]:gap-1">
          <For each={SECTION_GROUPS}>
            {(group) => (
              <div class="nav-group">
                <For each={group} keyed={(id) => id}>
                  {(id) => (
                    <button
                      type="button"
                      class="nav-item"
                      aria-current={props.at === id() ? "page" : undefined}
                      data-update={id() === "general" && hasAvailableUpdate() ? "" : undefined}
                      onClick={() => props.onPick(id())}
                    >
                      <Dynamic component={SECTION_META[id()][1]} aria-hidden="true" />
                      <span class="nav-label">{t(SECTION_META[id()][0])}</span>
                      <Next class="nav-chevron" aria-hidden="true" />
                    </button>
                  )}
                </For>
              </div>
            )}
          </For>
        </div>
        <footer
          class="nav-foot flex min-[72rem]:hidden items-center justify-center gap-2 mt-auto pt-6"
          aria-hidden="true"
        >
          <BrandMark class="nav-foot-mark" />
          <BrandWordmark class="nav-foot-word" />
        </footer>
      </nav>
    </>
  )
}
