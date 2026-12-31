import { Dynamic, type JSX } from "@solidjs/web"
import { For, Show } from "solid-js"
import { BrandMark, BrandWordmark } from "./brand-lockup.tsx"
import { Back, Bot, Card as CardIcon, Next, Package, Palette, Plugs, Sliders, Template, Tool, User } from "./icons.tsx"
import { type Key, t } from "./i18n.ts"
import { isSinglePane, SECTION_GROUPS, type Section } from "./settings-navigation.ts"
import { hasAvailableUpdate } from "./updater.ts"
import { wide } from "./viewport.ts"

const SECTION_META: Record<Section, [Key, (p: JSX.SvgSVGAttributes<SVGSVGElement>) => JSX.Element]> = {
  providers: ["settings.providers", Plugs],
  agents: ["settings.agents", Bot],
  templates: ["settings.templates", Template],
  mcp: ["settings.mcp", Tool],
  personas: ["settings.personas", User],
  packs: ["settings.packs", Package],
  cards: ["settings.cards", CardIcon],
  appearance: ["settings.appearance", Palette],
  general: ["settings.general", Sliders],
}

const SettingsPhoneBar = (props: {
  at: Section
  activePane: "nav" | "list" | "detail"
  backLabel: string
  onBack: () => void
}) => {
  const title = () => (props.activePane === "nav" ? t("common.settings") : t(SECTION_META[props.at][0]))
  const barVisible = () => props.activePane !== "detail" || isSinglePane(props.at)
  return (
    <Show when={barVisible()} fallback={<h1 class="sr-only">{title()}</h1>}>
      <header class="phone-bar">
        <button type="button" class="icon" aria-label={props.backLabel} onClick={() => props.onBack()}>
          <Back />
        </button>
        <h1 class="flex-1 min-w-0 text-heading font-semibold truncate">{title()}</h1>
      </header>
    </Show>
  )
}

const SettingsNav = (props: { at: Section; onPick: (s: Section) => void }) => (
  <nav class="nav-card" aria-label={t("common.settings")}>
    {/* Back on the desktop is in .shell-top above the canvas */}
    <Show when={wide()}>
      <div class="nav-title flex items-center gap-1 min-h-[var(--control)] pl-3">
        <h1 class="text-title font-[650]">{t("common.settings")}</h1>
      </div>
    </Show>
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
    <footer class="nav-foot flex min-[72rem]:hidden items-center justify-center gap-2 mt-auto pt-6" aria-hidden="true">
      <BrandMark class="nav-foot-mark" />
      <BrandWordmark class="nav-foot-word" />
    </footer>
  </nav>
)

export const SettingsFrame = (props: {
  at: Section
  activePane: "nav" | "list" | "detail"
  backLabel: string
  onPick: (s: Section) => void
  onBack: () => void
  children: JSX.Element
}) => (
  <>
    <Show
      when={wide()}
      fallback={
        <SettingsPhoneBar
          at={props.at}
          activePane={props.activePane}
          backLabel={props.backLabel}
          onBack={() => props.onBack()}
        />
      }
    >
      <SettingsNav at={props.at} onPick={(s) => props.onPick(s)} />
    </Show>
    <main id="settings-main" class="settings-main" tabindex={-1}>
      <Show
        when={wide() || props.activePane !== "nav"}
        fallback={<SettingsNav at={props.at} onPick={(s) => props.onPick(s)} />}
      >
        {props.children}
      </Show>
    </main>
  </>
)
